import { ElectronApplication, Page, expect, test } from '@playwright/test';

import { NavPage } from './pages/nav-page';
import { VolumesPage } from './pages/volumes-page';
import { startSlowerDesktop, teardown, tool } from './utils/TestUtils';

import { ContainerEngine } from '@pkg/config/settings';

/** Button indexes in the delete confirmation, matching its `buttons` array. */
const CONFIRM_DELETE = 0;
const CANCEL_DELETE = 1;

/**
 * Replace every native message box with one that answers `response` and
 * records the options it was given, so a test can assert what the user saw.
 */
async function answerMessageBox(electronApp: ElectronApplication, response: number) {
  await electronApp.evaluate(({ dialog }, response) => {
    (globalThis as any).lastMessageBox = undefined;
    dialog.showMessageBox = ((options: any) => {
      (globalThis as any).lastMessageBox = options;

      return Promise.resolve({ response, checkboxChecked: false });
    }) as typeof dialog.showMessageBox;
  }, response);
}

/** The options the last message box was shown with. */
function lastMessageBox(electronApp: ElectronApplication): Promise<any> {
  return electronApp.evaluate(() => (globalThis as any).lastMessageBox);
}

let page: Page;

test.describe.serial('Volumes Tests', () => {
  let electronApp: ElectronApplication;
  let testVolumeName: string;

  test.beforeAll(async({ colorScheme }, testInfo) => {
    [electronApp, page] = await startSlowerDesktop(testInfo, {
      kubernetes:      { enabled: false },
      containerEngine: { name: ContainerEngine.MOBY, allowedImages: { enabled: false } },
    });

    const navPage = new NavPage(page);
    await navPage.progressBecomesReady();
  });

  // The stub outlives the test that installs it.
  test.beforeEach(async() => {
    await answerMessageBox(electronApp, CONFIRM_DELETE);
  });

  test.afterAll(async({ colorScheme }, testInfo) => {
    if (testVolumeName) {
      try {
        await tool('docker', 'volume', 'rm', testVolumeName);
      } catch (error) {}
    }
    await teardown(electronApp, testInfo);
  });

  test('should navigate to volumes page', async() => {
    const navPage = new NavPage(page);
    const volumesPage = await navPage.navigateTo('Volumes');

    await expect(navPage.mainTitle).toHaveText('Volumes');
    await volumesPage.waitForTableToLoad();
  });

  test('should display volume in the list', async() => {
    const volumesPage = new VolumesPage(page);

    testVolumeName = `test-volume-${ Date.now() }`;

    try {
      await tool('docker', 'volume', 'create', testVolumeName);
    } catch (error) {
      console.error('Failed to create test volume:', error);
      throw error;
    }

    await page.reload();
    await volumesPage.waitForTableToLoad();

    await volumesPage.waitForVolumeToAppear(testVolumeName);
  });

  test('should show volume information', async() => {
    const volumesPage = new VolumesPage(page);

    await volumesPage.waitForVolumeToAppear(testVolumeName);

    const volumeInfo = volumesPage.getVolumeInfo(testVolumeName);

    await expect(volumeInfo.name).not.toBeEmpty();
    await expect(volumeInfo.driver).not.toBeEmpty();
    await expect(volumeInfo.mountpoint).not.toBeEmpty();
  });

  test('should browse volume files', async() => {
    const volumesPage = new VolumesPage(page);
    const directory = volumesPage.getFileInfo('/test-dir');
    const file = volumesPage.getFileInfo('/test-dir/test-file');
    // The page starts a container for each directory listing, so a listing can take a while.
    const timeout = 30_000;

    await tool('docker', 'run', '--rm', '--volume', `${ testVolumeName }:/data`, 'busybox',
      'sh', '-c', 'mkdir /data/test-dir && head -c 1536 /dev/zero > /data/test-dir/test-file');

    await volumesPage.browseVolumeFiles(testVolumeName);

    await page.waitForURL(`**/volumes/files/${ testVolumeName }`, {
      timeout: 10_000,
    });

    await expect(directory.name).toHaveText('test-dir', { timeout });
    await expect(file.row).toBeHidden();

    await directory.name.click();
    await expect(file.name).toHaveText('test-file', { timeout });
    await expect(file.size).toHaveText('1.5 KB');
    await expect(directory.row).toBeHidden();

    await volumesPage.fileBreadcrumbs.getByText('root').click();
    await expect(directory.row).toBeVisible({ timeout });
    await expect(file.row).toBeHidden();

    // Each directory has its own history entry.
    await page.goBack();
    await expect(file.row).toBeVisible({ timeout });
    await expect(directory.row).toBeHidden();

    await new NavPage(page).navigateTo('Volumes');
    await volumesPage.waitForTableToLoad();
  });

  test('should delete volume', async() => {
    const volumesPage = new VolumesPage(page);

    await volumesPage.waitForVolumeToAppear(testVolumeName);
    await expect(volumesPage.errorBanner).toBeHidden();
    await page.waitForFunction(async() => {
      return (await window.ddClient.docker.listContainers({ all: true })).length === 0;
    });
    // Cancelling the confirmation must leave the volume alone.
    await answerMessageBox(electronApp, CANCEL_DELETE);
    await volumesPage.deleteVolume(testVolumeName);
    await expect.poll(() => lastMessageBox(electronApp)).toMatchObject({
      detail:  testVolumeName,
      message: 'Delete 1 volume?',
    });
    // Without the reload the row is on screen even if the delete went ahead.
    await page.reload();
    await volumesPage.waitForTableToLoad();
    await volumesPage.waitForVolumeToAppear(testVolumeName);

    await answerMessageBox(electronApp, CONFIRM_DELETE);
    await volumesPage.deleteVolume(testVolumeName);
    await expect(volumesPage.errorBanner).toBeHidden();
    await expect(volumesPage.getVolumeRow(testVolumeName)).toBeHidden({
      timeout: 20_000,
    });

    testVolumeName = '';
  });

  test('should create multiple volumes for bulk operations', async() => {
    const volumeNames = [
      `test-bulk-volume-1-${ Date.now() }`,
      `test-bulk-volume-2-${ Date.now() }`,
      `test-bulk-volume-3-${ Date.now() }`,
    ];

    try {
      for (const volumeName of volumeNames) {
        await tool('docker', 'volume', 'create', volumeName);
      }

      await page.reload();
      const volumesPage = new VolumesPage(page);
      await volumesPage.waitForTableToLoad();
      await expect(volumesPage.errorBanner).toBeHidden();

      for (const volumeName of volumeNames) {
        await volumesPage.waitForVolumeToAppear(volumeName);
      }

      await answerMessageBox(electronApp, CANCEL_DELETE);
      await volumesPage.deleteBulkVolumes(volumeNames);
      await expect.poll(() => lastMessageBox(electronApp)).toMatchObject({
        message: 'Delete 3 volumes?',
      });

      const confirmation = await lastMessageBox(electronApp);

      for (const volumeName of volumeNames) {
        const row = volumesPage.getVolumeRow(volumeName);

        expect(confirmation.detail).toContain(volumeName);
        // Reloading to prove the volumes survived would clear the selection
        // the confirmed delete reuses.
        await expect(row).toBeVisible();
        await expect(row.locator('input[type="checkbox"]')).toBeChecked();
      }

      // The rows stay selected after a cancelled delete, so selecting them again
      // would clear the selection.
      await answerMessageBox(electronApp, CONFIRM_DELETE);
      await volumesPage.clickBulkDelete();
      await expect(volumesPage.errorBanner).toBeHidden();

      for (const volumeName of volumeNames) {
        await expect(volumesPage.getVolumeRow(volumeName)).toBeHidden({
          timeout: 10_000,
        });
      }

      await page.reload();
      await volumesPage.waitForTableToLoad();

      for (const volumeName of volumeNames) {
        await expect(volumesPage.getVolumeRow(volumeName)).toBeHidden();
      }
      await expect(volumesPage.errorBanner).toBeHidden();
    } catch (error) {
      for (const volumeName of volumeNames) {
        try {
          await tool('docker', 'volume', 'rm', volumeName);
        } catch (cleanupError) {}
      }
      throw error;
    }
  });

  test('should handle search functionality', async() => {
    const volumesPage = new VolumesPage(page);

    const searchVolumeName = `search-test-volume-${ Date.now() }`;
    const otherVolumeName = `other-volume-${ Date.now() }`;

    try {
      await tool('docker', 'volume', 'create', searchVolumeName);
      await tool('docker', 'volume', 'create', otherVolumeName);

      await page.reload();
      await volumesPage.waitForTableToLoad();
      await volumesPage.waitForVolumeToAppear(searchVolumeName);
      await volumesPage.waitForVolumeToAppear(otherVolumeName);

      await volumesPage.searchVolumes('search-test');

      await expect(volumesPage.getVolumeRow(otherVolumeName)).toBeHidden();
      await expect(volumesPage.getVolumeRow(searchVolumeName)).toBeVisible();

      const isPresent = await volumesPage.isVolumePresent(searchVolumeName);
      expect(isPresent).toBe(true);

      await volumesPage.searchVolumes('');
      await expect(volumesPage.getVolumeRow(otherVolumeName)).toBeVisible();
      await expect(volumesPage.getVolumeRow(searchVolumeName)).toBeVisible();
    } finally {
      for (const volumeName of [searchVolumeName, otherVolumeName]) {
        try {
          await tool('docker', 'volume', 'rm', volumeName);
        } catch (cleanupError) {}
      }
    }
  });

  test('should display error message in banner', async() => {
    const volumesPage = new VolumesPage(page);
    const volumeName = `test-volume-in-use-${ Date.now() }`;
    const containerName = `test-container-${ Date.now() }`;

    try {
      await tool('docker', 'volume', 'create', volumeName);

      // Create container that uses volume above
      await tool(
        'docker',
        'run',
        '--detach',
        '--name',
        containerName,
        '-v',
        `${ volumeName }:/data`,
        'alpine',
        'sleep',
        'inf',
      );

      await page.reload();
      await volumesPage.waitForTableToLoad();
      await volumesPage.waitForVolumeToAppear(volumeName);

      // Try to delete volume, results in error
      await volumesPage.deleteVolume(volumeName);

      await expect(volumesPage.errorBanner).toBeVisible();

      await expect(volumesPage.errorBanner).toContainText(/volume is in use/i);

      await expect(volumesPage.getVolumeRow(volumeName)).toBeVisible();
    } finally {
      try {
        await tool('docker', 'rm', '-f', containerName);
        await tool('docker', 'volume', 'rm', volumeName);
      } catch (cleanupError) {}
    }
  });

  test('should auto-refresh volumes list', async() => {
    const volumesPage = new VolumesPage(page);
    const autoRefreshVolumeName = `auto-refresh-test-${ Date.now() }`;

    try {
      await volumesPage.waitForTableToLoad();

      // Remove all existing volumes to ensure clean state
      try {
        const existingVolumes = await tool('docker', 'volume', 'ls', '--quiet');
        const volumeNames = existingVolumes.trim().split(/\s+/);

        if (volumeNames.length > 0) {
          await tool('docker', 'volume', 'rm', '--force', ...volumeNames);
        }
      } catch {}
      await expect(volumesPage.volumes).toHaveCount(0);

      await tool('docker', 'volume', 'create', autoRefreshVolumeName);

      await expect(volumesPage.getVolumeRow(autoRefreshVolumeName)).toBeVisible();

      const volumeInfo = volumesPage.getVolumeInfo(autoRefreshVolumeName);
      await expect(volumeInfo.name).not.toBeEmpty();
      await expect(volumeInfo.driver).not.toBeEmpty();

      await tool('docker', 'volume', 'rm', autoRefreshVolumeName);

      await expect(
        volumesPage.getVolumeRow(autoRefreshVolumeName),
      ).toBeHidden();
    } finally {
      try {
        await tool('docker', 'volume', 'rm', autoRefreshVolumeName);
      } catch {}
    }
  });
});
