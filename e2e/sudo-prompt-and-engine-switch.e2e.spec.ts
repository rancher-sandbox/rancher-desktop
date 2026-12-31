import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect, test } from '@playwright/test';

import { NavPage } from './pages/nav-page';
import { closeWindow, getSettings, isCI, resetData, restartTimeout, waitForExtensionSetup } from './utils/SpecUtils';
import { createDefaultSettings, startRancherDesktop, teardown, tool } from './utils/TestUtils';

import { ContainerEngine } from '@pkg/config/settings';
import paths from '@pkg/utils/paths';
import { hexEncode } from '@pkg/utils/string-encode';

import type { ElectronApplication, Page } from '@playwright/test';

/**
 * Replaces the UI checks of the manual QASE cases RD-36, RD-51 and RD-171.  All
 * of them need moby, and starting the VM is slow, so they share one app start.
 * bats/tests/containers/engine-switch.bats and
 * bats/tests/profile/system-profiles-and-host-files.bats check the parts that don't
 * need the UI.
 */

const dockerSocket = '/var/run/docker.sock';
const diskUsage = 'docker/disk-usage-extension';
const pluginDir = path.join(os.homedir(), '.docker', 'cli-plugins');

let electronApp: ElectronApplication;
let page: Page;
let navPage: NavPage;
let tempDir: string | undefined;
let foreignFile: string;
let originalSocket: object | undefined;

test.skip(!isCI, 'These tests delete all Rancher Desktop data and replace docker CLI plugins, so they only run in CI.');
test.skip(os.platform() === 'win32', 'Rancher Desktop does not use sudo or docker CLI plugin links on Windows');

/** Identify the docker socket, so that the test can tell if it was replaced. */
function getSocketState(): object | undefined {
  const stats = fs.lstatSync(dockerSocket, { throwIfNoEntry: false });

  return stats && { ino: stats.ino, ctimeMs: stats.ctimeMs };
}

/** Create a `sudo` that fails as if it needed a password, and return its directory. */
function createFailingSudo(tempDir: string): string {
  const binDir = path.join(tempDir, 'bin');

  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'sudo'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n', { mode: 0o755 });

  return binDir;
}

function replacePluginLink(name: string, target: string) {
  const link = path.join(pluginDir, name);

  fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link);
}

test.describe.serial('Sudo prompt and engine switch', { tag: '@scheduled' }, () => {
  const findWindow = (matches: (url: string) => boolean) => electronApp.windows().find(window => matches(window.url()));
  const isDiskUsageView = (url: string) => url.startsWith(`x-rd-extension://${ hexEncode(diskUsage) }/`);
  const diskUsageNavItem = () => page.locator(`.nav-item[data-id="extension:${ diskUsage }"]`);
  const card = (title: string) => page.locator(`[data-test="extension-card-${ title }"]`);

  test.beforeAll(async({ colorScheme }, testInfo) => {
    await resetData();

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-qase-'));
    foreignFile = path.join(tempDir, 'foreign-file');
    fs.writeFileSync(foreignFile, '');
    fs.mkdirSync(pluginDir, { recursive: true });
    // Rancher Desktop replaces a link to a missing file, but leaves a link to
    // an unrelated existing file alone.
    replacePluginLink('docker-buildx', foreignFile);
    replacePluginLink('docker-compose', path.join(tempDir, 'missing-file'));
    originalSocket = getSocketState();

    createDefaultSettings({
      application:     { adminAccess: true },
      containerEngine: { name: ContainerEngine.MOBY },
      kubernetes:      { enabled: false },
    });
    electronApp = await startRancherDesktop(testInfo, {
      mock:           false,
      noModalDialogs: false,
      timeout:        120_000,
      // Rancher Desktop shows its prompt only when sudo needs a password, but
      // sudo on CI runners doesn't need one.
      env:            { PATH: `${ createFailingSudo(tempDir) }${ path.delimiter }${ process.env.PATH }` },
    });
    page = await electronApp.firstWindow();
    navPage = new NavPage(page);
  });

  test.afterAll(async({ colorScheme }, testInfo) => {
    try {
      await teardown(electronApp, testInfo);
    } finally {
      for (const name of ['docker-buildx', 'docker-compose']) {
        fs.rmSync(path.join(pluginDir, name), { force: true });
      }
      if (tempDir) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });

  // https://app.qase.io/case/RD-36
  test('Rancher Desktop starts after the user declines administrative access', async() => {
    // The window opens with "#SudoPrompt", and then the router changes that to
    // "#/SudoPrompt".
    const isSudoPrompt = (url: string) => /#\/?SudoPrompt$/.test(url);

    await expect.poll(() => findWindow(isSudoPrompt)?.url(), { timeout: restartTimeout }).toBeDefined();

    const sudoPrompt = findWindow(isSudoPrompt)!;
    const reason = sudoPrompt.locator('details').filter({ hasText: dockerSocket });
    const checkbox = sudoPrompt.locator('.checkbox-container')
      .filter({ hasText: 'Always run without administrative access' }).locator('[role="checkbox"]');

    await reason.locator('summary').click();
    await expect(reason.getByText(dockerSocket, { exact: true })).toBeVisible();
    await checkbox.click();
    await expect(checkbox).toBeChecked();

    // A later test installs an extension, which fails until this setup is done.
    const extensionsReady = waitForExtensionSetup(page);

    await closeWindow(sudoPrompt, 'OK');
    await extensionsReady;
    await navPage.progressBecomesReady();

    expect((await getSettings()).application.adminAccess).toBe(false);
    expect(getSocketState()).toEqual(originalSocket);
    await tool('docker', '--context', 'rancher-desktop', 'info');
  });

  // https://app.qase.io/case/RD-51
  test('the Diagnostics page reports only the foreign docker CLI plugin link', async() => {
    const diagnosticsPage = await navPage.navigateTo('Diagnostics');
    const warningRow = (plugin: string) => diagnosticsPage.diagnostics.locator('tr.main-row')
      .filter({ has: diagnosticsPage.checkerRows(`RD_BIN_DOCKER_CLI_SYMLINK_${ plugin }`).muteButton });

    // The row appears only after the page has fetched the check results, so
    // allow more time.
    await expect(warningRow('DOCKER-BUILDX')).toContainText(
      `should be a symlink to ~/.rd/bin/docker-buildx, but points to ${ foreignFile }`, { timeout: 30_000 });
    await expect(warningRow('DOCKER-COMPOSE')).toHaveCount(0);
    expect(fs.readlinkSync(path.join(pluginDir, 'docker-compose'))).toBe(path.join(paths.integration, 'docker-compose'));
  });

  // https://app.qase.io/case/RD-171
  test('switching to containerd removes an open extension that needs moby', async() => {
    await tool('rdctl', 'extension', 'install', `${ diskUsage }:0.2.8`);
    await diskUsageNavItem().click();
    await expect.poll(() => findWindow(isDiskUsageView)?.url(), { timeout: 60_000 }).toBeDefined();
    await expect(findWindow(isDiskUsageView)!.locator('body')).toHaveText(/\S/, { timeout: 60_000, useInnerText: true });

    await tool('rdctl', 'set', '--container-engine.name=containerd');
    await expect(page.locator('.empty-state-heading')).toHaveText('Extension removed', { timeout: restartTimeout });
    await expect(diskUsageNavItem()).toHaveCount(0);
    await expect.poll(() => findWindow(isDiskUsageView)?.url()).toBeUndefined();

    // Newman works with containerd, so its card shows that the catalog has loaded.
    await navPage.navigateTo('Extensions');
    await expect(card('newman')).toBeVisible();
    await expect(card('disk usage')).toHaveCount(0);
  });
});
