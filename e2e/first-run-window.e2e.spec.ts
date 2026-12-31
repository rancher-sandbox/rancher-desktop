import fs from 'fs';
import path from 'path';

import { expect, test } from '@playwright/test';

import { checkbox, closeWindow, getSettings, isCI, lockFile, radio, resetData, selectRadio } from './utils/SpecUtils';
import { startRancherDesktop, teardown } from './utils/TestUtils';

import { ContainerEngine } from '@pkg/config/settings';
import { PathManagementStrategy } from '@pkg/integrations/pathManager';
import paths from '@pkg/utils/paths';

import type { ElectronApplication } from '@playwright/test';

/**
 * Replaces the checks of the first-run window in the manual QASE cases RD-1 to
 * RD-4.  The test needs a real backend, because the mock backend doesn't have any
 * Kubernetes versions to choose from.  The backend never starts, so the test
 * checks only that the choices are saved.
 */

const versionCache = path.join(paths.cache, 'k3s-versions.json');

let electronApp: ElectronApplication;

test.skip(!isCI, 'This test deletes all Rancher Desktop data and edits shell startup files, so it only runs in CI.');

test.beforeAll(async({ colorScheme }, testInfo) => {
  await resetData();
  fs.rmSync(versionCache, { force: true });
  // The app shows the first-run window in spite of the lock, but doesn't start the VM.
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ action: 'Testing the first-run window' }));
  electronApp = await startRancherDesktop(testInfo, { mock: false, noModalDialogs: false, timeout: 120_000 });
});

test.afterAll(async({ colorScheme }, testInfo) => {
  try {
    await teardown(electronApp, testInfo);
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
});

// https://app.qase.io/case/RD-1
// https://app.qase.io/case/RD-2
// https://app.qase.io/case/RD-3
// https://app.qase.io/case/RD-4
test('the choices in the first-run window are saved', async() => {
  const firstRun = await electronApp.firstWindow();
  const kubernetes = checkbox(firstRun, 'Enable Kubernetes');
  const versions = firstRun.locator('.select-k8s-version select');
  const containerd = radio(firstRun.locator('.container-engine'), 'containerd');

  await expect(versions).toHaveValue(/^\d+\.\d+\.\d+$/, { timeout: 60_000 });

  // The app also downloads a new version list.  When that arrives, the window selects
  // the default version again, even if the user has already picked another one.  So
  // wait until the app has saved the new list.
  await expect(() => JSON.parse(fs.readFileSync(versionCache, 'utf-8'))).toPass({ timeout: 60_000 })
    .catch(() => console.log('The app did not download a new version list; using the bundled one.'));
  // The app sends the new list to the window as soon as it has saved it, so the answer
  // to this request arrives later.
  await firstRun.evaluate(() => new Promise<void>((resolve) => {
    const { ipcRenderer } = (window as any).require('electron');

    ipcRenderer.once('k8s-versions', () => resolve());
    ipcRenderer.send('k8s-versions');
  }));

  const defaultVersion = await versions.inputValue();
  const allVersions = await versions.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value));
  const version = allVersions.find(version => version !== defaultVersion)!;

  expect(version, 'The list must have a version that is not the default').toBeDefined();
  await versions.selectOption(version);

  await expect(kubernetes).toBeChecked();
  await kubernetes.click();
  await expect(kubernetes).not.toBeChecked();

  await expect(containerd).not.toBeChecked();
  await selectRadio(containerd);

  if (process.platform !== 'win32') {
    const manual = radio(firstRun.locator('.path-management'), 'Manual');

    // The window saves this choice when it closes, or when the version changes.  The
    // version is already set, so here only closing the window saves it.
    await expect(manual).not.toBeChecked();
    await selectRadio(manual);
  }

  await expect(versions).toHaveValue(version);
  await closeWindow(firstRun, 'OK');
  // The window doesn't wait for the app to save the settings before it closes.
  await expect.poll(getSettings, { timeout: 30_000 }).toMatchObject({
    application:     { pathManagementStrategy: PathManagementStrategy.Manual },
    containerEngine: { name: ContainerEngine.CONTAINERD },
    kubernetes:      { enabled: false, version },
  });
});
