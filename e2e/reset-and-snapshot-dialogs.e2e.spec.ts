import fs from 'fs';
import path from 'path';

import { expect, test } from '@playwright/test';

import { NavPage } from './pages/nav-page';
import {
  cancelWaitTime, clickAndWait, closeWindow, createSnapshotError, expectModal, isCI, lockFile, openWindow, resetData, seedSnapshot,
  settingsFile, snapshotCard,
} from './utils/SpecUtils';
import { createDefaultSettings, reportAsset, startRancherDesktop, teardown, teardownApp, tool } from './utils/TestUtils';

import paths from '@pkg/utils/paths';

import type { ElectronApplication, Locator, Page, TestInfo } from '@playwright/test';

/**
 * Replaces the UI checks of the manual QASE cases RD-13, RD-14, RD-60 to RD-62,
 * RD-173, RD-176, RD-178, RD-180, RD-181, and RD-183.
 * reset-and-restore.bats and failed-snapshots.bats in bats/tests/snapshots check what
 * Kubernetes resets and snapshots do to the data.
 */

// On Windows a reset that keeps the cache keeps only its k3s directory and the list of
// Kubernetes versions.
const cacheMarker = path.join(paths.cache, 'k3s', 'qase-marker');

let electronApp: ElectronApplication;
let page: Page;
let navPage: NavPage;
let running = false;

test.skip(!isCI, 'These tests delete all Rancher Desktop data, so they only run in CI.');

async function launch(testInfo: TestInfo, logVariant: string) {
  createDefaultSettings();
  electronApp = await startRancherDesktop(testInfo, { logVariant });
  running = true;
  page = await electronApp.firstWindow();
  navPage = new NavPage(page);
}

async function teardownIfRunning(testInfo: TestInfo) {
  if (running) {
    running = false;
    await teardown(electronApp, testInfo);
  }
}

function dialogButton(dialog: Page, name: string): Locator {
  return dialog.getByRole('button', { name, exact: true });
}

/** Click a button that makes the app quit. */
async function quitWith(button: Locator, testInfo: TestInfo) {
  // Playwright can't save the trace once the app has quit.
  await electronApp.context().tracing.stop({ path: reportAsset(testInfo) });
  running = false;
  try {
    await clickAndWait(button, electronApp.waitForEvent('close', { timeout: 60_000 }));
  } catch (ex) {
    await teardownApp(electronApp);
    throw ex;
  }
}

async function factoryReset(keepCache: boolean, testInfo: TestInfo) {
  fs.mkdirSync(path.dirname(cacheMarker), { recursive: true });
  fs.writeFileSync(cacheMarker, '');

  const { factoryResetButton } = await navPage.navigateTo('Troubleshooting');
  const dialog = await openWindow(electronApp, 'Dialog', factoryResetButton);

  const keepCacheCheckbox = dialog.getByRole('checkbox', { name: 'Keep cached Kubernetes images' });

  await expect(keepCacheCheckbox).not.toBeChecked();
  await keepCacheCheckbox.setChecked(keepCache);
  await quitWith(dialogButton(dialog, 'Factory Reset'), testInfo);
  // On Windows the cache is in the app's data directory.
  const remainingFiles = keepCache && process.platform === 'win32' ? ['cache'] : undefined;

  // rdctl may still be deleting data after the app has quit.
  await expect.poll(() => fs.promises.readdir(paths.appHome).catch(() => undefined), { timeout: 60_000 }).toEqual(remainingFiles);
  expect(fs.existsSync(settingsFile)).toBe(false);
  await expect.poll(() => fs.existsSync(cacheMarker), { timeout: 60_000 }).toBe(keepCache);
}

test.describe.serial('Kubernetes reset and Snapshots page', () => {
  /** Click "Show logs" in an error dialog, and check that the app opens the log directory. */
  async function checkShowLogs(dialog: Page, testInfo: TestInfo) {
    await electronApp.evaluate(({ shell }) => {
      const openedPaths: string[] = (globalThis as any).openedPaths = [];

      shell.openPath = (path) => {
        openedPaths.push(path);

        // An empty string means that Electron could open the path.
        return Promise.resolve('');
      };
    });
    await dialog.getByText('Show logs').click();
    // startRancherDesktop() makes the app write its logs to this directory.
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).openedPaths)).toEqual([reportAsset(testInfo, 'log')]);
  }

  test.beforeAll(async({ colorScheme }, testInfo) => {
    await resetData();
    // The app shows the date in the local time zone, and this constructor uses that too.
    seedSnapshot('00000000-0000-4000-8000-000000000001', 'Seeded', 'Seeded description', new Date(2021, 1, 3, 16, 5));
    seedSnapshot('00000000-0000-4000-8000-000000000002', 'Without settings', 'Without settings description');
    await launch(testInfo, 'snapshots');
    await navPage.progressBecomesReady();
  });

  test.afterAll(({ colorScheme }, testInfo) => teardownIfRunning(testInfo));

  // https://app.qase.io/case/RD-13
  // https://app.qase.io/case/RD-14
  test('Reset Kubernetes requests a wipe only when the checkbox is checked', async({ colorScheme }, testInfo) => {
    const resetButton = page.locator('[data-test="k8sResetBtn"]');
    const getLog = () => fs.promises.readFile(path.join(reportAsset(testInfo, 'log'), 'background.log'), 'utf-8');
    const getModes = () => electronApp.evaluate(() => (globalThis as any).resetModes);

    await electronApp.evaluate(({ ipcMain }) => {
      const modes: string[] = (globalThis as any).resetModes = [];

      ipcMain.on('k8s-reset', (_event, mode) => modes.push(mode));
    });
    await navPage.navigateTo('Troubleshooting');

    await closeWindow(await openWindow(electronApp, 'Dialog', resetButton), 'Cancel');

    let dialog = await openWindow(electronApp, 'Dialog', resetButton);

    await expect(dialog.getByText('Reset Kubernetes?')).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'Delete container images' })).not.toBeChecked();
    await closeWindow(dialog, 'Reset');
    await expect.poll(getModes).toEqual(['fast']);
    // The mock backend doesn't have any data, so the log has to show whether the app deletes the VM.
    await page.waitForTimeout(cancelWaitTime);
    expect(await getLog()).not.toContain('Deleting VM to reset');

    dialog = await openWindow(electronApp, 'Dialog', resetButton);
    await dialog.getByRole('checkbox', { name: 'Delete container images' }).check();
    await closeWindow(dialog, 'Reset');
    await expect.poll(getModes).toEqual(['fast', 'wipe']);
    await expect.poll(getLog, { timeout: 30_000 }).toContain('Deleted VM to reset');
    await navPage.progressBecomesReady();
  });

  // https://app.qase.io/case/RD-176
  test('a snapshot cannot reuse an existing name', async() => {
    const { createSnapshotButton, createSnapshotNameInput } = await navPage.navigateTo('Snapshots');

    await expect(snapshotCard(page, 'Seeded')).toContainText('Seeded description');
    await createSnapshotButton.click();
    await createSnapshotNameInput.fill('Seeded');
    await expect(page.locator('button.create')).toBeDisabled();
    await createSnapshotNameInput.fill('Seeded2');
    await expect(page.locator('button.create')).toBeEnabled();
    await page.locator('button.back').click();
    await expect(page.locator('.snapshot-card')).toHaveCount(2);
  });

  // https://app.qase.io/case/RD-173
  // https://app.qase.io/case/RD-183
  test('deleting a snapshot asks for confirmation', async() => {
    const created = 'Created on 2021-02-03 at 16:05';

    await expect(snapshotCard(page, 'Seeded')).toContainText(created);

    const deleteButton = snapshotCard(page, 'Seeded').getByRole('button', { name: 'Delete' });
    const dialog = await openWindow(electronApp, 'SnapshotsDialog', deleteButton);

    await expect(dialog.getByRole('heading', { name: 'Permanently delete snapshot?' })).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Seeded' })).toBeVisible();
    await expect(dialog.getByText(created)).toBeVisible();
    await closeWindow(dialog, 'Cancel');
    await page.waitForTimeout(cancelWaitTime);
    await expect(snapshotCard(page, 'Seeded')).toBeVisible();

    await closeWindow(await openWindow(electronApp, 'SnapshotsDialog', deleteButton), 'Delete');
    await expect(page.locator('.snapshots .event')).toContainText('Deleted Seeded');
    await expect(snapshotCard(page, 'Seeded')).toHaveCount(0);
  });

  // https://app.qase.io/case/RD-180
  test('failing to create a snapshot shows the error', async({ colorScheme }, testInfo) => {
    const { createSnapshotButton, createSnapshotNameInput } = await navPage.navigateTo('Snapshots');

    await createSnapshotButton.click();
    await createSnapshotNameInput.fill('Failing');
    fs.rmSync(settingsFile);

    const dialog = await openWindow(electronApp, 'SnapshotsDialog', page.locator('button.create'));

    await expect(dialog.locator('.banner.error')).toContainText(createSnapshotError, { timeout: 60_000 });
    await checkShowLogs(dialog, testInfo);
    await closeWindow(dialog, 'Close');
    await navPage.progressBecomesReady();
    await navPage.navigateTo('Snapshots');
    await expect(page.locator('.snapshot-card')).toHaveCount(1);
  });

  // https://app.qase.io/case/RD-181
  test('failing to restore a snapshot shows the error and quits the app', async({ colorScheme }, testInfo) => {
    const restoreButton = snapshotCard(page, 'Without settings').getByRole('button', { name: 'Restore' });
    const confirmation = await openWindow(electronApp, 'SnapshotsDialog', restoreButton);

    await expect(confirmation.getByText('replace your current installation')).toBeVisible();

    const dialog = await openWindow(electronApp, 'SnapshotsDialog', dialogButton(confirmation, 'Restore'));

    await expect(dialog.getByRole('heading', { name: 'Error restoring snapshot' })).toBeVisible({ timeout: 60_000 });
    // On Windows rdctl imports the WSL distros first, and the seeded snapshot doesn't have any.
    await expect(dialog.locator('.banner.error'))
      .toContainText(process.platform === 'win32' ? 'failed to import WSL distro' : 'settings.json');
    await checkShowLogs(dialog, testInfo);
    await quitWith(dialogButton(dialog, 'Quit Rancher Desktop'), testInfo);
  });
});

test.describe.serial('Startup with a snapshot lock, and Factory Reset', () => {
  test.beforeAll(async({ colorScheme }, testInfo) => {
    await resetData();
    fs.mkdirSync(paths.appHome, { recursive: true });
    fs.writeFileSync(lockFile, JSON.stringify({ action: 'Creating snapshot "other"' }));
    await launch(testInfo, 'keep-cache');
  });

  test.afterAll(({ colorScheme }, testInfo) => teardownIfRunning(testInfo));

  // https://app.qase.io/case/RD-178
  test('a dialog blocks the app until the snapshot lock is gone', async() => {
    const isLockDialog = (window: Page) => /#\/?SnapshotsDialog$/.test(window.url());
    const dialog = electronApp.windows().find(isLockDialog) ?? await electronApp.waitForEvent('window', isLockDialog);

    await expect(dialog.getByRole('heading', { name: 'Creating snapshot "other"' })).toBeVisible();
    await expectModal(electronApp, dialog);
    await expect(dialog.getByRole('button')).toHaveCount(0);
    expect(JSON.parse(await tool('rdctl', 'api', '/v1/backend_state'))).toEqual({ vmState: 'STOPPED', locked: true });

    await Promise.all([dialog.waitForEvent('close'), fs.promises.rm(lockFile)]);
    await navPage.progressBecomesReady();
  });

  // https://app.qase.io/case/RD-60
  // https://app.qase.io/case/RD-61
  // https://app.qase.io/case/RD-62
  test('cancelling a Factory Reset keeps the app running', async() => {
    const { factoryResetButton } = await navPage.navigateTo('Troubleshooting');

    await closeWindow(await openWindow(electronApp, 'Dialog', factoryResetButton), 'Cancel');
    await page.waitForTimeout(cancelWaitTime);
    await expect(factoryResetButton).toBeVisible();
    expect(fs.existsSync(settingsFile)).toBe(true);
  });

  // https://app.qase.io/case/RD-60
  // https://app.qase.io/case/RD-61
  // https://app.qase.io/case/RD-62
  test('Factory Reset keeps the cache when asked to', async({ colorScheme }, testInfo) => {
    await factoryReset(true, testInfo);
  });
});

test.describe.serial('Factory Reset without keeping the cache', () => {
  test.beforeAll(async({ colorScheme }, testInfo) => {
    await resetData();
    await launch(testInfo, 'drop-cache');
    await navPage.progressBecomesReady();
  });

  test.afterAll(({ colorScheme }, testInfo) => teardownIfRunning(testInfo));

  // https://app.qase.io/case/RD-60
  // https://app.qase.io/case/RD-61
  // https://app.qase.io/case/RD-62
  test('Factory Reset deletes the cache by default', async({ colorScheme }, testInfo) => {
    await factoryReset(false, testInfo);
  });
});
