import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect, test } from '@playwright/test';

import { getSettings, isCI, resetData } from './utils';

import { DiagnosticsPage } from '@/e2e/pages/diagnostics-page';
import { NavPage } from '@/e2e/pages/nav-page';
import { createDefaultSettings, startRancherDesktop, teardown, tool } from '@/e2e/utils/TestUtils';
import { Settings } from '@pkg/config/settings';
import paths from '@pkg/utils/paths';

import type { ElectronApplication, Locator, Page, TestInfo } from '@playwright/test';

/**
 * Replaces the manual QASE cases RD-50 and RD-52.  Both tests use the check
 * that looks for ~/.rd/bin in the PATH of a bash login shell.  The check fails
 * on a fresh CI runner, because the default test settings turn off PATH
 * management.
 */

const checkId = 'RD_BIN_IN_BASH_PATH';

let electronApp: ElectronApplication;
let page: Page;
let diagnosticsPage: DiagnosticsPage;

test.skip(!isCI, 'These tests delete all Rancher Desktop data and edit shell startup files, so they only run in CI.');
test.skip(os.platform() === 'win32', 'Rancher Desktop does not check the PATH of bash on Windows');

async function launch(testInfo: TestInfo) {
  await resetData();
  createDefaultSettings();
  electronApp = await startRancherDesktop(testInfo);
  page = await electronApp.firstWindow();

  const navPage = new NavPage(page);

  await navPage.progressBecomesReady();
  diagnosticsPage = await navPage.navigateTo('Diagnostics');
}

async function getDiagnosticsSettings(): Promise<Settings['diagnostics']> {
  return (await getSettings()).diagnostics;
}

async function getLastUpdate(): Promise<string> {
  return JSON.parse(await tool('rdctl', 'api', '/v1/diagnostic_checks')).last_update;
}

/** Click Rerun, and wait until all checks have run. */
async function rerun() {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/v1/diagnostic_checks')),
    diagnosticsPage.diagnostics.getByRole('button', { name: 'Rerun' }).click(),
  ]);

  expect(response.status()).toBe(200);
}

function warningRow(): Locator {
  return diagnosticsPage.diagnostics.locator('tr.main-row').filter({ has: diagnosticsPage.checkerRows(checkId).muteButton });
}

/** Click the visible part of a toggle switch, since its input element is transparent. */
async function setToggle(toggle: Locator, checked: boolean) {
  await expect(toggle.locator('input')).toBeChecked({ checked: !checked });
  await toggle.locator('.switch').click();
  await expect(toggle.locator('input')).toBeChecked({ checked });
}

/** Format a time in the page, since its locale can differ from the one in Node. */
function formatInPage(time?: string): Promise<string> {
  return page.evaluate(time => (time ? new Date(time) : new Date()).toLocaleString(), time);
}

/** Find the startup file for bash login shells. */
function bashLoginFile(): string {
  // Bash reads only the first of these files that exists.
  const candidates = ['.bash_profile', '.bash_login', '.profile'].map(name => path.join(os.homedir(), name));

  return candidates.find(file => fs.existsSync(file)) ?? candidates[0];
}

test.describe.serial('Diagnostics', () => {
  test.beforeAll(({ colorScheme }, testInfo) => launch(testInfo));

  test.afterAll(({ colorScheme }, testInfo) => teardown(electronApp, testInfo));

  // https://app.qase.io/case/RD-50
  test('a failed check can be muted and unmuted', async() => {
    const muteToggle = diagnosticsPage.checkerRows(checkId).muteButton;
    const showMutedToggle = diagnosticsPage.diagnostics.locator('.result-info .toggle-container');

    // The row appears only after the startup checks have run and the page has
    // fetched their results, so allow more time.
    await expect(warningRow()).toBeVisible({ timeout: 30_000 });
    await rerun();
    await expect(warningRow()).toContainText('The ~/.rd/bin directory has not been added to the PATH');

    // Here the row disappears with its toggle, so setToggle() can't check the new state.
    await muteToggle.locator('.switch').click();
    await expect(warningRow()).toHaveCount(0);
    expect((await getDiagnosticsSettings()).mutedChecks).toMatchObject({ [checkId]: true });

    await setToggle(showMutedToggle, true);
    await expect(warningRow()).toBeVisible();
    await expect(muteToggle.locator('input')).toBeChecked();
    expect((await getDiagnosticsSettings()).showMuted).toBe(true);

    // The toggles move before the settings change, so wait for the settings.
    await setToggle(muteToggle, false);
    await expect.poll(async() => (await getDiagnosticsSettings()).mutedChecks[checkId]).toBeFalsy();
    await setToggle(showMutedToggle, false);
    await expect.poll(async() => (await getDiagnosticsSettings()).showMuted).toBe(false);
    await expect(warningRow()).toBeVisible();
    await expect(muteToggle.locator('input')).not.toBeChecked();
  });

  // https://app.qase.io/case/RD-52
  test('Rerun updates the results and the time of the last run', async() => {
    const lastRun = diagnosticsPage.diagnostics.locator('.elapsed-timespan');
    const loginFile = bashLoginFile();
    const originalContents = fs.existsSync(loginFile) ? fs.readFileSync(loginFile) : undefined;

    await expect(warningRow()).toBeVisible();
    try {
      fs.appendFileSync(loginFile, `\nexport PATH="${ paths.integration }:$PATH"\n`);

      const oldUpdate = await getLastUpdate();
      const oldTitle = await formatInPage(oldUpdate);

      await expect(lastRun).toHaveAttribute('title', oldTitle);
      // The title shows only whole seconds.  Wait until the second of the last run
      // is over, so that the new run gets a different title.
      await expect.poll(() => formatInPage()).not.toBe(oldTitle);
      await rerun();
      await expect(warningRow()).toHaveCount(0);

      const newUpdate = await getLastUpdate();

      expect(Date.parse(newUpdate)).toBeGreaterThan(Date.parse(oldUpdate));
      await expect(lastRun).toHaveAttribute('title', await formatInPage(newUpdate));
    } finally {
      if (originalContents) {
        fs.writeFileSync(loginFile, originalContents);
      } else {
        fs.rmSync(loginFile, { force: true });
      }
    }
    await rerun();
    await expect(warningRow()).toBeVisible();
  });
});
