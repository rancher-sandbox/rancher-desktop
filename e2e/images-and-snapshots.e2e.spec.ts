import fs from 'fs';

import { expect, test } from '@playwright/test';

import { NavPage } from './pages/nav-page';
import {
  bulkDeleteImages, bulkDeleteImagesButton, cancelWaitTime, closeWindow, expectModal, getBackendState, getImageNames, getSettings,
  imageRow, imageRows, isCI, lockFile, openWindow, resetData, snapshotCard,
} from './utils/SpecUtils';
import { getFullPathForTool, startSlowerDesktop, teardown, tool } from './utils/TestUtils';

import { ContainerEngine } from '@pkg/config/settings';
import { spawnFile } from '@pkg/utils/childProcess';
import paths from '@pkg/utils/paths';

import type { ElectronApplication, Locator, Page } from '@playwright/test';

/**
 * Replaces the UI checks of the manual QASE cases RD-38 to RD-40, RD-173,
 * RD-174, RD-177, and RD-186.  bats/tests/snapshots/reset-and-restore.bats checks
 * that a restored snapshot has the containers and their data.
 */

const images = ['ghcr.io/rancher-sandbox/bats/alpine', 'ghcr.io/rancher-sandbox/bats/busybox'];
// The Images page doesn't offer to delete Rancher Desktop's own image for extensions.  It also
// protects every image whose name starts with "rancher/", because Kubernetes uses such images.
const rancherImage = 'rancher/qase-protected';
const protectedImages = ['ghcr.io/rancher-sandbox/rancher-desktop/rdx-proxy', rancherImage];
// RD-186 asks for a snapshot with this name.
const quotesName = '""';
const dialogURL = /#\/?SnapshotsDialog$/;
const operationTimeout = 5 * 60_000;

let electronApp: ElectronApplication;
let page: Page;
let navPage: NavPage;

test.skip(!isCI, 'These tests delete all snapshots and replace the VM, so they only run in CI.');

function openDialog(button: Locator): Promise<Page> {
  return openWindow(electronApp, 'SnapshotsDialog', button);
}

function openPreferences(): Promise<Page> {
  return openWindow(electronApp, 'preferences', navPage.preferencesButton);
}

async function waitForClose(window: Page) {
  if (!window.isClosed()) {
    await window.waitForEvent('close', { timeout: operationTimeout });
  }
}

test.describe.serial('Images and Snapshots pages', { tag: '@scheduled' }, () => {
  const snapshotEvent = () => page.locator('.snapshots .event');

  /** Fill in and submit the form to create a snapshot, and return the dialog that blocks the app. */
  async function createSnapshot(name: string, description: string): Promise<Page> {
    const { createSnapshotButton, createSnapshotNameInput, createSnapshotDescInput } = await navPage.navigateTo('Snapshots');

    await createSnapshotButton.click();
    await createSnapshotNameInput.fill(name);
    await createSnapshotDescInput.fill(description);

    return await openDialog(page.locator('button.create'));
  }

  /**
   * Check the dialog that blocks the app during a snapshot operation. Wait until
   * it closes and the backend is ready again.
   */
  async function waitForOperation(dialog: Page, title: string) {
    await expect(dialog.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expectModal(electronApp, dialog);
    await expect(dialog.locator('.progress')).toBeVisible();
    await expect(dialog.getByRole('button')).toHaveText(['Cancel']);
    await waitForClose(dialog);
    await navPage.progressBecomesReady();
  }

  async function getQuitOnClose(): Promise<boolean> {
    return (await getSettings()).application.window.quitOnClose;
  }

  test.beforeAll(async({ colorScheme }, testInfo) => {
    await resetData();
    [electronApp, page] = await startSlowerDesktop(testInfo, {
      kubernetes:      { enabled: false },
      containerEngine: { name: ContainerEngine.MOBY, allowedImages: { enabled: false } },
    });
    navPage = new NavPage(page);
    await navPage.progressBecomesReady();
    for (const name of images) {
      await tool('docker', 'pull', name);
    }
  });

  test.afterAll(({ colorScheme }, testInfo) => teardown(electronApp, testInfo));

  // https://app.qase.io/case/RD-39
  test('cancelling a bulk delete keeps the images', async() => {
    await navPage.navigateTo('Images');
    for (const name of images) {
      await imageRow(page, name).locator('.selection-checkbox').click();
    }
    await bulkDeleteImages(electronApp, page, images, 'Cancel');
    await page.waitForTimeout(cancelWaitTime);
    expect(await getImageNames('docker')).toEqual(expect.arrayContaining(images));
    for (const name of images) {
      await expect(imageRow(page, name)).toBeVisible();
    }
  });

  // https://app.qase.io/case/RD-173
  test('cancelling the form does not create a snapshot', async() => {
    const { createSnapshotButton, createSnapshotNameInput } = await navPage.navigateTo('Snapshots');

    await createSnapshotButton.click();
    // RD-173 asks for a name with regex characters.
    await createSnapshotNameInput.fill('^Snap.*[1]$');
    await page.locator('button.back').click();
    await page.waitForTimeout(cancelWaitTime);
    await expect(page.getByText('No snapshots found')).toBeVisible();
    // The page lists only complete snapshots.  While rdctl is still creating one,
    // the lock file exists.
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  // https://app.qase.io/case/RD-173
  // https://app.qase.io/case/RD-186
  test('creating a snapshot blocks the app and adds a snapshot card', async() => {
    await tool('rdctl', 'set', '--application.window.quit-on-close=true');

    const preferences = await openPreferences();
    const dialog = await createSnapshot(quotesName, 'First snapshot');

    await waitForClose(preferences);
    await waitForOperation(dialog, `Creating ${ quotesName }`);
    await expect(snapshotCard(page, quotesName)).toContainText('First snapshot');
    await expect(snapshotCard(page, quotesName).getByRole('button')).toHaveText(['Delete', 'Restore']);
  });

  // https://app.qase.io/case/RD-173
  // Known bug: the page never shows this message. The create page passes it in
  // route params, but vue-router drops params that are not in the route's path.
  test.fail('the Snapshots page confirms the creation of a snapshot', async() => {
    await expect(snapshotEvent()).toContainText(`Created ${ quotesName }`);
  });

  // https://app.qase.io/case/RD-40
  test('selecting all images shows how many can be deleted', async() => {
    await tool('docker', 'tag', `${ images[0] }:latest`, rancherImage);
    await navPage.navigateTo('Images');
    for (const name of protectedImages) {
      await expect(imageRow(page, name)).toBeVisible({ timeout: 60_000 });
    }
    await page.getByTestId('sortable-table_check_select_all').click();
    await bulkDeleteImagesButton(page).hover();
    await expect(page.getByText(`Available for 2 of the ${ await imageRows(page).count() } selected`)).toBeVisible();
  });

  // https://app.qase.io/case/RD-38
  // https://app.qase.io/case/RD-40
  test('a bulk delete skips the protected images', async() => {
    await bulkDeleteImages(electronApp, page, images, 'Delete');
    for (const name of images) {
      await expect(imageRow(page, name)).toHaveCount(0, { timeout: 60_000 });
    }
    for (const name of protectedImages) {
      await expect(imageRow(page, name)).toBeVisible();
    }

    const remaining = await getImageNames('docker');

    expect(remaining).toEqual(expect.arrayContaining(protectedImages));
    expect(remaining).not.toContain(images[0]);
    expect(remaining).not.toContain(images[1]);
  });

  // https://app.qase.io/case/RD-174
  test('cancelling the confirmation does not restore the snapshot', async() => {
    await tool('rdctl', 'set', '--application.window.quit-on-close=false');
    await navPage.navigateTo('Snapshots');

    const dialog = await openDialog(snapshotCard(page, quotesName).getByRole('button', { name: 'Restore' }));

    await expect(dialog.getByText('replace your current installation')).toBeVisible();
    await closeWindow(dialog, 'Cancel');
    await page.waitForTimeout(cancelWaitTime);
    // Restoring the snapshot would open another dialog, lock the backend and stop it.
    expect(electronApp.windows().filter(window => dialogURL.test(window.url()))).toHaveLength(0);
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(await getBackendState()).toBe('DISABLED');
    expect(await getQuitOnClose()).toBe(false);
  });

  // https://app.qase.io/case/RD-174
  test('restoring a snapshot brings back the settings and the images', async() => {
    const statusBarEngine = page.locator('footer .status-bar-item').filter({ hasText: 'CE:' }).locator('.item-value');

    // The snapshot was created with moby, so use another engine before restoring it.
    await tool('rdctl', 'set', '--container-engine.name=containerd');
    await expect.poll(getBackendState).toMatch(/STOPPING|STOPPED|STARTING/);
    await navPage.progressBecomesReady();
    await expect(statusBarEngine).toHaveText('containerd');

    const preferences = await openPreferences();
    const confirmation = await openDialog(snapshotCard(page, quotesName).getByRole('button', { name: 'Restore' }));
    const dialog = await openDialog(confirmation.getByRole('button', { name: 'Restore', exact: true }));

    await waitForClose(preferences);
    await waitForOperation(dialog, `Restoring ${ quotesName }`);
    await expect(snapshotEvent()).toContainText(`Restored ${ quotesName }`);
    expect(await getQuitOnClose()).toBe(true);
    await expect(statusBarEngine).toHaveText('moby');

    await navPage.navigateTo('Images');
    for (const name of images) {
      await expect(imageRow(page, name)).toBeVisible({ timeout: 60_000 });
    }
  });

  // https://app.qase.io/case/RD-177
  test('a snapshot created by rdctl blocks the app and other operations', async() => {
    await navPage.navigateTo('Snapshots');

    const created = tool('rdctl', 'snapshot', 'create', 'Snap2');
    const dialog = await electronApp.waitForEvent('window', window => dialogURL.test(window.url()));

    await expect(dialog.getByRole('heading', { name: 'Creating snapshot "Snap2"' })).toBeVisible();
    await expectModal(electronApp, dialog);
    await expect(dialog.getByRole('button')).toHaveCount(0);
    // tool() would fail the test when the command fails.
    await expect(spawnFile(getFullPathForTool('rdctl'), ['snapshot', 'restore', quotesName], { stdio: 'pipe' }))
      .rejects.toMatchObject({ stderr: expect.stringContaining('backend lock file already exists') });

    await created;
    await waitForClose(dialog);
    await navPage.progressBecomesReady();
    await expect(snapshotCard(page, 'Snap2')).toBeVisible();
    await expect(snapshotCard(page, quotesName)).toBeVisible();
  });

  // https://app.qase.io/case/RD-173
  test('cancelling the creation keeps only the earlier snapshots', async() => {
    const dialog = await createSnapshot('Cancelled', '');

    // Cancelling kills the rdctl process that creates the snapshot, so wait until
    // rdctl has created the lock file.
    await expect.poll(() => fs.existsSync(lockFile), { timeout: 60_000 }).toBe(true);
    await closeWindow(dialog, 'Cancel');
    await expect.poll(() => fs.existsSync(lockFile), { timeout: operationTimeout }).toBe(false);
    await expect(snapshotCard(page, quotesName)).toBeVisible();
    expect(fs.readdirSync(paths.snapshots)).toHaveLength(2);
  });

  // https://app.qase.io/case/RD-173
  // Known bug: vue-router drops this message too, like the one for the creation.
  // The page shows the message for a cancelled restore of the first snapshot instead,
  // because an earlier restore leaves its listener for the cancel event behind.
  test.fail('the Snapshots page confirms the cancellation of a snapshot', async() => {
    await expect(snapshotEvent()).toContainText('Cancelled creation of Cancelled');
  });

  // https://app.qase.io/case/RD-173
  // Creating a snapshot stops the backend, and cancelling doesn't interrupt that.
  test('the backend stops although the snapshot was cancelled', async() => {
    await expect.poll(getBackendState, { timeout: operationTimeout }).toBe('STOPPED');
  });

  // https://app.qase.io/case/RD-173
  // Known bug: https://github.com/rancher-sandbox/rancher-desktop/issues/7950
  test.fail('the backend restarts after the snapshot was cancelled', async() => {
    await expect.poll(getBackendState, { timeout: 120_000 }).toBe('DISABLED');
  });
});
