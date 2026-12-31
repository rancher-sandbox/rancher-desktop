import fs from 'fs';
import path from 'path';

import { expect, test } from '@playwright/test';

import { NavPage } from './pages/nav-page';
import { PreferencesPage } from './pages/preferences';
import {
  answerMessageBox, bulkDeleteImages, cancelWaitTime, clickAndWait, closeWindow, getBackendState, getImageNames, getMessageBox,
  getSettings, imageRow, isCI, openWindow, resetData, restartTimeout, widenWindow,
} from './utils/SpecUtils';
import { kubectl, startSlowerDesktop, teardown, tool } from './utils/TestUtils';

import { ContainerEngine, CURRENT_SETTINGS_VERSION } from '@pkg/config/settings';
import paths from '@pkg/utils/paths';

import type { ElectronApplication, Locator, Page } from '@playwright/test';

/**
 * Replaces the UI checks of the manual QASE cases RD-9, RD-10, RD-49, and
 * RD-64 to RD-66 that need a real backend, and those of RD-38 for containerd.
 * bats/tests/k8s/up-downgrade-k8s.bats checks what a version change does to
 * workloads and images, bats/tests/k8s/offline.bats checks what else works offline, and
 * bats/tests/containers/allowed-images.bats checks which pulls are refused.
 */

const lowVersion = '1.32.7';
const highVersion = '1.33.3';
const allowedImage = 'ghcr.io/rancher-sandbox/bats/busybox';
const refusedImage = 'ghcr.io/rancher-sandbox/bats/alpine';
// A pattern can be a regular expression.  Of the two images above, this one
// matches only the allowed one.
const allowedPattern = 'ghcr.io/rancher-sandbox/bats/[^/]+box';

let electronApp: ElectronApplication;
let page: Page;
let navPage: NavPage;

test.skip(!isCI, 'These tests delete all Rancher Desktop data, so they only run in CI.');

test.describe.serial('Kubernetes version and image pulls', { tag: '@scheduled' }, () => {
  /** Open the Preferences window, and find the list of Kubernetes versions. */
  async function openVersionList(): Promise<{ window: Page, select: Locator }> {
    const window = await openWindow(electronApp, 'preferences', navPage.preferencesButton);
    const { kubernetes } = new PreferencesPage(window);

    await kubernetes.nav.click();

    return { window, select: kubernetes.kubernetesVersion.locator('select') };
  }

  /** Open the Preferences window, and select a Kubernetes version. */
  async function selectVersion(before: string, after: string): Promise<{ window: Page, applyButton: Locator }> {
    const { window, select } = await openVersionList();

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
      containerEngine: { name: engine, allowedImages: { enabled, patterns: [allowedPattern] } },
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
    await widenWindow(electronApp, page);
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

  // https://app.qase.io/case/RD-49
  test('the version list has only the cached versions while offline', async() => {
    const cachedVersions = fs.readdirSync(path.join(paths.cache, 'k3s'))
      .flatMap(name => /^v(.+)\+k3s\d+$/.exec(name)?.[1] ?? [])
      .sort();
    const expectStatus = (status: 'online' | 'offline') =>
      expect(page.locator('.networkStatusInfo .item-value')).toHaveText(status, { timeout: 60_000 });
    const setProxy = async(config: { mode?: 'system', proxyRules?: string }, status: 'online' | 'offline') => {
      await electronApp.evaluate(async({ session }, config) => {
        await session.defaultSession.setProxy(config);
        await session.defaultSession.closeAllConnections();
      }, config);
      await expectStatus(status);
    };
    const expectVersions = async(check: (versions: string[]) => void) => {
      const { window, select } = await openVersionList();

      await expect(async() => {
        check(await select.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)));
      }).toPass({ timeout: 30_000 });
      await closeWindow(window, 'Cancel');
    };

    // The earlier tests have downloaded both versions.
    expect(cachedVersions).toEqual(expect.arrayContaining([lowVersion, highVersion]));
    // A single failed connectivity check also shortens the list.
    await expectStatus('online');
    await expectVersions(versions => expect(versions.length).toBeGreaterThan(cachedVersions.length));

    // This proxy doesn't exist, so the app's CONNECTED_TO_INTERNET check fails.
    await setProxy({ proxyRules: '127.0.0.1:1' }, 'offline');
    await expectVersions(versions => expect(versions.sort()).toEqual(cachedVersions));

    await setProxy({ mode: 'system' }, 'online');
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

  // images-and-snapshots.e2e.spec.ts checks this for moby.
  // https://app.qase.io/case/RD-38
  test('a bulk delete removes the images pulled with containerd', async() => {
    const images = [refusedImage, allowedImage];

    await navPage.navigateTo('Images');
    for (const name of images) {
      await imageRow(page, name).locator('.selection-checkbox').click();
    }
    expect(await getImageNames('nerdctl')).toEqual(expect.arrayContaining(images));
    await bulkDeleteImages(electronApp, page, images, 'Delete');
    for (const name of images) {
      await expect(imageRow(page, name)).toHaveCount(0, { timeout: 60_000 });
    }

    const remaining = await getImageNames('nerdctl');

    expect(remaining).not.toContain(refusedImage);
    expect(remaining).not.toContain(allowedImage);
  });
});
