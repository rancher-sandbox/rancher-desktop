/**
 * Helpers shared by the specs in this directory.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect } from '@playwright/test';

import { tool } from '@/e2e/utils/TestUtils';
import { Settings } from '@pkg/config/settings';
import { reopenLogs } from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';

import type { ElectronApplication, Locator, Page } from '@playwright/test';

/**
 * Whether the specs may run.  They delete all Rancher Desktop data and the whole
 * kubeconfig, so check for the exact value that GitHub sets.  Each spec has to pass
 * this to its own `test.skip()`, because a skip applies only to the file that calls it.
 */
export const isCI = process.env.CI === 'true';

export const settingsFile = path.join(paths.config, 'settings.json');

/** If this file exists when the app starts, the backend doesn't start until the file is gone. */
export const lockFile = path.join(paths.appHome, 'backend.lock');

/**
 * Part of the error from rdctl when it creates a snapshot without a settings file.
 * On Windows rdctl exports the WSL distros first, and that already fails, because
 * the mock backend doesn't create any.
 */
export const createSnapshotError = process.platform === 'win32' ? 'failed to export WSL distro' : 'settings.json';

/** How long the backend can take to start or restart, in milliseconds. */
export const restartTimeout = 10 * 60_000;

/**
 * How long to wait after cancelling an action, in milliseconds.  If the app
 * starts the action anyway, that takes a moment to show.  So wait first, and only
 * then check that nothing has changed.
 */
export const cancelWaitTime = 5_000;

/**
 * Delete the kubeconfig and all Rancher Desktop data except the cache, so that
 * nothing from an earlier spec is left.  Call this before starting the app.
 */
export async function resetData() {
  // A factory reset keeps the snapshots, and the directory that contains them.
  fs.rmSync(paths.snapshots, { recursive: true, force: true });
  fs.rmSync(lockFile, { force: true });
  // A factory reset also keeps the kubeconfig.  If an earlier spec started Kubernetes,
  // the rancher-desktop context is still in there, but its cluster is gone.  The mock
  // backend doesn't start a new one.  The app still starts Steve, the API server for
  // the dashboard, with that context.  Steve can't reach the cluster, so the app waits
  // 30 seconds for Steve before it shows that the backend is ready.
  fs.rmSync(path.join(os.homedir(), '.kube', 'config'), { force: true });
  await tool('rdctl', 'reset', '--factory');
  // The reset also deleted the log files that this process has open.
  reopenLogs();
}

/** Create a snapshot that rdctl can list.  Restoring it fails, because it doesn't have a settings.json. */
export function seedSnapshot(id: string, name: string, description: string) {
  const dir = path.join(paths.snapshots, id);

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify({
    id, name, description, created: new Date().toISOString(),
  }));
  // rdctl lists only snapshots that have this file.
  fs.writeFileSync(path.join(dir, 'complete.txt'), '');
}

export async function getSettings(): Promise<Settings> {
  return JSON.parse(await tool('rdctl', 'list-settings'));
}

/** Get the state of the backend.  DISABLED means that it is running without Kubernetes. */
export async function getBackendState(): Promise<string> {
  return JSON.parse(await tool('rdctl', 'api', '/v1/backend_state')).vmState;
}

/**
 * Click a button, and wait for the resulting event.  The click can close
 * the button's own window before Playwright is done with it.  Playwright then
 * reports an error, so ignore a failed click if the event still arrives.
 */
export async function clickAndWait<T>(button: Locator, event: Promise<T>): Promise<T> {
  // The code below waits for the click even if the event never arrives.  Without
  // a timeout, Playwright could keep trying to click until the test times out.
  const click = button.click({ timeout: 30_000 }).then(() => undefined, (error: Error) => error);

  try {
    const result = await event;

    await click;

    return result;
  } catch (error: any) {
    const clickError = await click;

    if (!clickError) {
      throw error;
    }
    throw new Error(`${ error.message }\nThe click failed too: ${ clickError.message }`, { cause: error });
  }
}

/** Click a button that opens a window, and return that window. */
export function openWindow(electronApp: ElectronApplication, id: 'preferences' | 'Dialog' | 'SnapshotsDialog', button: Locator): Promise<Page> {
  return clickAndWait(button,
    electronApp.waitForEvent('window', window => new RegExp(`#/?${ id }\\b`, 'i').test(window.url())));
}

/** Click a button that closes its own window. */
export async function closeWindow(window: Page, buttonName: string) {
  await clickAndWait(window.getByRole('button', { name: buttonName, exact: true }), window.waitForEvent('close'));
}

/** Check that a dialog blocks its parent window. */
export async function expectModal(electronApp: ElectronApplication, dialog: Page) {
  const window = await electronApp.browserWindow(dialog);

  expect(await window.evaluate((window: Electron.BrowserWindow) => window.isModal() && !!window.getParentWindow())).toBe(true);
}

/**
 * Replace the native message box, because Playwright can't click it.  From
 * now on, every message box returns the given answer without being shown, and
 * getMessageBox() returns the options of the latest one.
 */
export async function answerMessageBox(electronApp: ElectronApplication, answer: string) {
  await electronApp.evaluate(({ dialog }, answer) => {
    (globalThis as any).messageBox = undefined;
    (dialog as any).showMessageBox = (...args: any[]) => {
      const options: Electron.MessageBoxOptions = args.at(-1);

      (globalThis as any).messageBox = options;

      return Promise.resolve({ response: options.buttons?.indexOf(answer), checkboxChecked: false });
    };
  }, answer);
}

export function getMessageBox(electronApp: ElectronApplication): Promise<Electron.MessageBoxOptions | undefined> {
  return electronApp.evaluate(() => (globalThis as any).messageBox);
}

/**
 * Wait until the app has set up the installed extensions.  The app does that
 * after the backend reports that it is ready, and then the window fetches the
 * list of extensions.  This function only notices a fetch that ends after the
 * call, so call it before the backend has finished starting.
 */
export async function waitForExtensionSetup(page: Page) {
  await page.waitForResponse(response => response.ok() && response.request().method() === 'GET' &&
    new URL(response.url()).pathname === '/v1/extensions', { timeout: restartTimeout });
}

/** Find the card of a snapshot on the Snapshots page. */
export function snapshotCard(page: Page, name: string): Locator {
  return page.locator('.snapshot-card').filter({ has: page.getByRole('heading', { name, exact: true }) });
}
