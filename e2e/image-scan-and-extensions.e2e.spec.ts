import { expect, test } from '@playwright/test';

import { NavPage } from './pages/nav-page';
import { isCI, resetData, waitForExtensionSetup } from './utils/SpecUtils';
import { startSlowerDesktop, teardown, tool } from './utils/TestUtils';

import { ContainerEngine, CURRENT_SETTINGS_VERSION } from '@pkg/config/settings';
import { hexEncode } from '@pkg/utils/string-encode';

import type { ElectronApplication, Page } from '@playwright/test';

/**
 * Replaces the manual QASE cases RD-18, RD-90 and RD-151.  RD-90 installs the
 * Epinio extension, which needs Kubernetes.  These tests install Newman and
 * Tachometer instead, so they can run without Kubernetes.
 */

const scannedImage = 'ghcr.io/rancher-sandbox/bats/alpine';
const hostAPIs = 'ghcr.io/rancher-sandbox/rancher-desktop/rdx-host-api-test';
const newman = 'joycelin79/newman-extension';
const tachometer = 'julianb90/tachometer';
// Trivy downloads its vulnerability database before the first scan.
const scanTimeout = 10 * 60_000;
const installTimeout = 5 * 60_000;

let electronApp: ElectronApplication;
let page: Page;
let navPage: NavPage;
let hostAPIsPage: Page;

test.skip(!isCI, 'These tests delete all Rancher Desktop data, so they only run in CI.');

test.describe.serial('Image scan and extensions', { tag: '@scheduled' }, () => {
  const card = (title: string) => page.locator(`[data-test="extension-card-${ title }"]`);
  const installButton = (title: string) => card(title).locator('[data-test="button-install"]');
  const removeButton = (title: string) => card(title).locator('[data-test="button-uninstall"]');
  const navItem = (id: string) => page.locator(`.nav-item[data-id="extension:${ id }"]`);
  const installedRow = (id: string) => page.locator(`tr.main-row[data-node-id="${ id }"]`);
  const extensionError = () => page.getByRole('heading', { name: 'Error rendering extension' });

  /**
   * Replace the native dialogs, notifications and browser launches, because
   * Playwright can't see them.  getNativeCalls() returns the recorded calls.
   */
  async function recordNativeCalls() {
    await electronApp.evaluate(({ dialog, Notification, shell }) => {
      const calls = {
        externalURLs: [] as string[], messageBoxes: [] as string[], notifications: [] as object[], openDialogs: [] as object[],
      };

      (globalThis as any).nativeCalls = calls;
      (shell as any).openExternal = (url: string) => {
        calls.externalURLs.push(url);

        return Promise.resolve();
      };
      (dialog as any).showMessageBox = (...args: any[]) => {
        calls.messageBoxes.push(args.at(-1).message);

        return Promise.resolve({ response: 0, checkboxChecked: false });
      };
      (dialog as any).showOpenDialog = (...args: any[]) => {
        calls.openDialogs.push(args.at(-1));

        return Promise.resolve((globalThis as any).openDialogResult);
      };
      Notification.prototype.show = function() {
        calls.notifications.push({ title: this.title, body: this.body });
      };
    });
  }

  const getNativeCalls = () => electronApp.evaluate(() => (globalThis as any).nativeCalls);

  async function setOpenDialogResult(result: Electron.OpenDialogReturnValue) {
    await electronApp.evaluate((_, result) => {
      (globalThis as any).openDialogResult = result;
    }, result);
  }

  /** Turn the allowed-images list on or off, and wait until the backend has restarted. */
  async function setAllowedImages(enabled: boolean) {
    await Promise.all([
      waitForExtensionSetup(page),
      tool('rdctl', 'api', '/v1/settings', '--method', 'PUT', '--body', JSON.stringify({
        version:         CURRENT_SETTINGS_VERSION,
        containerEngine: { allowedImages: { enabled, patterns: [scannedImage] } },
      })),
    ]);
    await navPage.progressBecomesReady();
  }

  /**
   * Click the sidebar item of an extension, and wait until its page shows some
   * text.  Playwright treats that page as a window, although it is a view inside
   * the main window.
   */
  async function openExtension(id: string): Promise<Page> {
    const origin = `x-rd-extension://${ hexEncode(id) }/`;
    const findPage = () => electronApp.windows().find(window => window.url().startsWith(origin));

    await navItem(id).click();
    await expect.poll(() => findPage()?.url(), { timeout: 60_000 }).toBeDefined();

    const extensionPage = findPage()!;

    await expect(extensionPage.locator('body')).toHaveText(/\S/, { timeout: 60_000, useInnerText: true });
    await expect(extensionError()).toHaveCount(0);

    return extensionPage;
  }

  /** Count the views inside the main window.  An open extension is one of them, and it covers the page. */
  async function getViewCount(): Promise<number> {
    const window = await electronApp.browserWindow(page);

    return await window.evaluate((window: Electron.BrowserWindow) => window.contentView.children.length);
  }

  const getWindowCount = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

  test.beforeAll(async({ colorScheme }, testInfo) => {
    await resetData();
    [electronApp, page] = await startSlowerDesktop(testInfo, {
      kubernetes:      { enabled: false },
      containerEngine: { name: ContainerEngine.MOBY, allowedImages: { enabled: false } },
    });
    navPage = new NavPage(page);
    await waitForExtensionSetup(page);
    await navPage.progressBecomesReady();
    await recordNativeCalls();
  });

  test.afterAll(({ colorScheme }, testInfo) => teardown(electronApp, testInfo));

  // https://app.qase.io/case/RD-18
  test('scanning an image shows its vulnerabilities', async() => {
    const imageRow = page.locator('[data-test="imagesTableRows"] tr.main-row').filter({ hasText: scannedImage });
    const scanOutput = page.locator('#imageManagerOutput');

    await navPage.navigateTo('Images');
    await tool('docker', 'pull', scannedImage);
    await expect(imageRow).toBeVisible({ timeout: 60_000 });
    await imageRow.locator('.role-multi-action').click();
    await page.getByTestId('actionmenu').getByText('Scan...', { exact: true }).click();
    await expect(navPage.mainTitle).toHaveText(`Scan details for '${ scannedImage }:latest'`);

    // The page hides the output when the scan ends, even if it failed.
    await expect(scanOutput).toBeVisible();
    await expect(scanOutput).toBeHidden({ timeout: scanTimeout });
    expect((await getNativeCalls()).messageBoxes).toEqual([]);
    await expect(page.locator('.banner')).toHaveCount(0);
    // The page shows an empty table if it doesn't get the scan result, so look
    // for a vulnerability.  This old Alpine image has many.
    await expect(page.getByRole('link', { name: /^CVE-\d+-\d+$/ }).first()).toBeVisible();
  });

  // https://app.qase.io/case/RD-151
  test('an extension can open a web page', async() => {
    await tool('rdctl', 'extension', 'install', `${ hostAPIs }:latest`);
    hostAPIsPage = await openExtension(hostAPIs);
    await hostAPIsPage.getByRole('button', { name: 'Open in web page' }).click();
    await expect.poll(async() => (await getNativeCalls()).externalURLs).toEqual(['https://rancherdesktop.io']);
  });

  // https://app.qase.io/case/RD-151
  test('an extension can let the user choose files', async() => {
    const filePaths = ['/tmp/first.txt', '/tmp/second.txt'];
    const chooseButton = hostAPIsPage.getByRole('button', { name: 'Choose File' });
    const cancelled = hostAPIsPage.locator('#dialogCancelled');
    const chosenFiles = hostAPIsPage.locator('#dialogFilePaths option');

    await setOpenDialogResult({ canceled: true, filePaths: [] });
    await chooseButton.click();
    await expect(cancelled).toBeChecked();
    await expect(chosenFiles).toHaveCount(0);

    await setOpenDialogResult({ canceled: false, filePaths });
    await hostAPIsPage.locator('#dialogOptions').selectOption(['openFile', 'multiSelections']);
    await chooseButton.click();
    await expect(chosenFiles).toHaveText(filePaths);
    await expect(cancelled).not.toBeChecked();
    expect((await getNativeCalls()).openDialogs).toEqual([{}, { properties: ['openFile', 'multiSelections'] }]);
  });

  // https://app.qase.io/case/RD-151
  test('an extension can show notifications', async() => {
    for (const button of ['Success', 'Warning', 'Error']) {
      await hostAPIsPage.getByRole('button', { name: button }).click();
    }
    await expect.poll(async() => (await getNativeCalls()).notifications).toEqual([
      { title: 'Success', body: 'This is a success toast' },
      { title: 'Warning', body: 'This is a warning toast' },
      { title: 'Error', body: 'This is a error toast' },
    ]);
  });

  // https://app.qase.io/case/RD-90
  test('installing an extension from the catalog adds it to the sidebar', async() => {
    const { tabInstalled } = await navPage.navigateTo('Extensions');

    await installButton('newman').click();
    await expect(removeButton('newman')).toBeVisible({ timeout: installTimeout });
    await expect(installButton('newman')).toHaveCount(0);

    await tabInstalled.click();
    await expect(installedRow(newman)).toContainText('Newman');
    await expect(installedRow(newman).getByRole('button', { name: 'Remove', exact: true })).toBeVisible();

    await openExtension(newman);
  });

  // https://app.qase.io/case/RD-90
  // QASE disconnects the network to make the installation fail.  A CI runner
  // can't do that, so the test turns on the allowed-images list, which doesn't
  // include Tachometer.
  test('a failed installation shows an error and does not install the extension', async() => {
    await setAllowedImages(true);
    await navPage.navigateTo('Extensions');
    await expect(navItem(newman)).toBeVisible();

    await installButton('tachometer').click();
    // The card hides the error again after three seconds.
    await expect(card('tachometer').locator('.banner')).toHaveText('Unprocessable Entity', { timeout: installTimeout });
    await expect(installButton('tachometer')).toBeVisible();
    await expect(navItem(tachometer)).toHaveCount(0);
    expect(await tool('rdctl', 'extension', 'ls')).not.toContain(tachometer);
  });

  // https://app.qase.io/case/RD-90
  test('the sidebar switches between two extensions in the same window', async() => {
    await setAllowedImages(false);
    await navPage.navigateTo('Extensions');
    await installButton('tachometer').click();
    await expect(removeButton('tachometer')).toBeVisible({ timeout: installTimeout });

    const windowCount = await getWindowCount();
    const { messageBoxes } = await getNativeCalls();

    for (const id of [newman, tachometer, newman]) {
      await openExtension(id);
    }
    expect(await getWindowCount()).toBe(windowCount);
    expect((await getNativeCalls()).messageBoxes).toEqual(messageBoxes);

    // Leaving the extension has to remove its view.
    const viewCount = await getViewCount();

    await navPage.navigateTo('General');
    await expect.poll(getViewCount).toBe(viewCount - 1);
  });

  // https://app.qase.io/case/RD-90
  test('an extension can be uninstalled from the catalog', async() => {
    const { tabInstalled } = await navPage.navigateTo('Extensions');

    await removeButton('newman').click();
    await expect(installButton('newman')).toBeVisible({ timeout: 120_000 });
    await expect(navItem(newman)).toHaveCount(0);

    await tabInstalled.click();
    await expect(installedRow(tachometer)).toBeVisible();
    await expect(installedRow(newman)).toHaveCount(0);

    const installed = await tool('rdctl', 'extension', 'ls');

    expect(installed).toContain(tachometer);
    expect(installed).not.toContain(newman);
  });
});
