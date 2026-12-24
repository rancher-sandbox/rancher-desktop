import { expect, test } from '@playwright/test';

import {
  answerMessageBox, cancelWaitTime, clickAndWait, getBackendState, getMessageBox, getSettings, isCI, openWindow, resetData,
  restartTimeout,
} from './utils';

import { NavPage } from '@/e2e/pages/nav-page';
import { PreferencesPage } from '@/e2e/pages/preferences';
import { kubectl, startSlowerDesktop, teardown, tool } from '@/e2e/utils/TestUtils';
import { ContainerEngine, CURRENT_SETTINGS_VERSION } from '@pkg/config/settings';

import type { ElectronApplication, Locator, Page } from '@playwright/test';

/**
 * Replaces the UI checks of the manual QASE cases RD-9, RD-10 and RD-64
 * to RD-66 that need a real backend.  bats/tests/k8s/up-downgrade-k8s.bats checks
 * what a version change does to workloads and images, and
 * bats/tests/containers/allowed-images.bats checks which pulls are refused.
 */

const lowVersion = '1.32.7';
const highVersion = '1.33.3';
const allowedImage = 'ghcr.io/rancher-sandbox/bats/busybox';
const refusedImage = 'ghcr.io/rancher-sandbox/bats/alpine';

let electronApp: ElectronApplication;
let page: Page;
let navPage: NavPage;

test.skip(!isCI, 'These tests delete all Rancher Desktop data, so they only run in CI.');

test.describe.serial('Kubernetes version and image pulls', () => {
  /** Open the Preferences window, and select a Kubernetes version. */
  async function selectVersion(before: string, after: string): Promise<{ window: Page, applyButton: Locator }> {
    const window = await openWindow(electronApp, 'preferences', navPage.preferencesButton);
    const { kubernetes } = new PreferencesPage(window);
    const select = kubernetes.kubernetesVersion.locator('select');

    await kubernetes.nav.click();
    await expect(select).toHaveValue(before);
    await select.selectOption(after);

    return { window, applyButton: window.getByRole('button', { name: 'Apply', exact: true }) };
  }

  async function waitForKubernetes(version: string) {
    // kubectl fails while the backend restarts.
    await expect.poll(async() => {
      try {
        return JSON.parse(await kubectl('get', 'nodes', '--output', 'json')).items[0]?.status.nodeInfo.kubeletVersion;
      } catch {}
    }, { timeout: restartTimeout }).toContain(`v${ version }+k3s`);
    await navPage.progressBecomesReady();
  }

  /** Select the engine, turn the allowed-images list on or off, and wait until the backend has restarted. */
  async function setAllowedImages(engine: ContainerEngine, enabled: boolean) {
    await tool('rdctl', 'api', '/v1/settings', '--method', 'PUT', '--body', JSON.stringify({
      version:         CURRENT_SETTINGS_VERSION,
      containerEngine: { name: engine, allowedImages: { enabled, patterns: [allowedImage] } },
      // The backend restarts faster without Kubernetes.
      kubernetes:      { enabled: false },
    }));
    await expect.poll(getBackendState).toMatch(/STOPPING|STOPPED|STARTING/);
    await navPage.progressBecomesReady();
  }

  /** Pull an image from the Images page, and return the element with the output. */
  async function pullImage(name: string, { allowedImagesEnabled }: { allowedImagesEnabled: boolean }): Promise<Locator> {
    await navPage.navigateTo('Images');
    await page.locator('[data-test="addImageButton"]').click();
    await expect(page.locator('.image-input input')).toBeVisible();
    // The page shows the notice only after it has read the settings.  The app
    // answers in order, so once this answer arrives, the page has its own.
    await page.evaluate(() => new Promise<void>((resolve) => {
      const { ipcRenderer } = (window as any).require('electron');

      ipcRenderer.once('settings-read', () => resolve());
      ipcRenderer.send('settings-read');
    }));
    await expect(page.getByText('The image name needs to match one of the patterns'))
      .toBeVisible({ visible: allowedImagesEnabled });
    await page.locator('.image-input input').fill(name);
    await page.locator('.image-input button').click();

    return page.locator('#imageManagerOutput');
  }

  test.beforeAll(async({ colorScheme }, testInfo) => {
    await resetData();
    [electronApp, page] = await startSlowerDesktop(testInfo, {
      kubernetes:      { enabled: true, version: lowVersion },
      containerEngine: { name: ContainerEngine.MOBY, allowedImages: { enabled: false } },
    });
    navPage = new NavPage(page);
    await waitForKubernetes(lowVersion);
  });

  test.afterAll(({ colorScheme }, testInfo) => teardown(electronApp, testInfo));

  // https://app.qase.io/case/RD-9
  test('selecting a newer version upgrades Kubernetes without a warning', async() => {
    await answerMessageBox(electronApp, 'Cancel');

    const { window, applyButton } = await selectVersion(lowVersion, highVersion);

    await clickAndWait(applyButton, window.waitForEvent('close'));
    expect(await getMessageBox(electronApp)).toBeUndefined();
    await waitForKubernetes(highVersion);
  });

  // https://app.qase.io/case/RD-10
  test('selecting an older version warns about the reset before it downgrades Kubernetes', async() => {
    await answerMessageBox(electronApp, 'Cancel');

    const { window, applyButton } = await selectVersion(highVersion, lowVersion);

    await applyButton.click();
    await expect.poll(() => getMessageBox(electronApp)).toMatchObject({
      message: 'Apply preferences and reset Kubernetes?',
      buttons: ['Apply and reset', 'Cancel'],
    });
    await page.waitForTimeout(cancelWaitTime);
    expect((await getSettings()).kubernetes.version).toBe(highVersion);

    await answerMessageBox(electronApp, 'Apply and reset');
    await clickAndWait(applyButton, window.waitForEvent('close'));
    await waitForKubernetes(lowVersion);
  });

  // moby shows the message from the proxy that refuses the pull.  nerdctl sends only
  // a HEAD request, so it never gets that message and shows just the HTTP status.
  for (const [engine, refusal] of [
    [ContainerEngine.MOBY, /not covered by the Rancher Desktop allowed-images list/],
    [ContainerEngine.CONTAINERD, /403 Forbidden/],
  ] as const) {
    // https://app.qase.io/case/RD-64
    // https://app.qase.io/case/RD-65
    test(`the Images page shows whether a pull with ${ engine } was allowed or refused`, async() => {
      await setAllowedImages(engine, true);

      await expect(await pullImage(allowedImage, { allowedImagesEnabled: true })).toContainClass('success', { timeout: 120_000 });

      const output = await pullImage(refusedImage, { allowedImagesEnabled: true });

      await expect(output).toContainClass('failure', { timeout: 120_000 });
      await expect(output).toHaveValue(refusal);
    });

    // https://app.qase.io/case/RD-66
    test(`the Images page pulls a refused image with ${ engine } once the list is disabled`, async() => {
      await setAllowedImages(engine, false);
      await expect(await pullImage(refusedImage, { allowedImagesEnabled: false })).toContainClass('success', { timeout: 120_000 });
    });
  }
});
