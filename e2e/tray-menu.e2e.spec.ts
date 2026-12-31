import fs from 'fs';

import { expect, test } from '@playwright/test';

import { NavPage } from './pages/nav-page';
import { getBackendState, isCI, lockFile, resetData, restartTimeout } from './utils/SpecUtils';
import { createDefaultSettings, startRancherDesktop, teardown, tool } from './utils/TestUtils';
import { clickTrayItem, readTrayMenu, startTrayHost, stopTrayHost } from './utils/tray/tray';

import { ContainerEngine } from '@pkg/config/settings';
import { spawnFile } from '@pkg/utils/childProcess';

import type { ElectronApplication, Page } from '@playwright/test';

/**
 * Replaces the tray checks of the manual QASE cases RD-1, RD-2, RD-20, RD-23, RD-24,
 * RD-47, RD-74, RD-75, RD-173, RD-174, and RD-188, and the focus check of RD-71.
 * The tests read and click the menu from outside the app.  They can't see the picture
 * of the icon, so they don't notice a wrong one.  preferences-settings.e2e.spec.ts checks
 * the options for the icon and the background start in the Preferences window.
 *
 * The tests need a real backend, because the mock backend is never in the state
 * DISABLED.
 */

const actionItems = [
  'Open main window', 'Open preferences dialog', 'Open cluster dashboard', 'Kubernetes Contexts', 'Quit Rancher Desktop',
];

let electronApp: ElectronApplication;

test.skip(!isCI, 'These tests delete all Rancher Desktop data, so they only run in CI.');

test.describe.serial('Tray menu', { tag: '@scheduled' }, () => {
  let menuWithoutKubernetes: Map<string, boolean>;
  let mainWindow: Page;

  /** Wait until the menu passes the check, and return the menu. */
  async function waitForMenu(check: (menu: Map<string, boolean>) => void): Promise<Map<string, boolean>> {
    let menu = new Map<string, boolean>();

    await expect(async() => {
      menu = await readTrayMenu(electronApp);
      check(menu);
    }).toPass({ timeout: 120_000 });

    return menu;
  }

  const waitForItems = (...labels: string[]) =>
    waitForMenu(menu => expect([...menu.keys()]).toEqual(expect.arrayContaining(labels)));

  /**
   * Wait until the backend is in this state.  Call this before waiting for a menu item
   * that depends on the state, because the backend can take longer to start than
   * waitForMenu() waits.  Also, on macOS and Windows every read opens the menu.
   */
  async function waitForBackend(state: 'DISABLED' | 'STARTED') {
    await expect(async() => {
      expect(await getBackendState()).toBe(state);
    }).toPass({ timeout: restartTimeout });
  }

  const countWindows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

  /**
   * Click "Open main window" in the menu until the check passes.  The app can react to
   * a click a moment after clickTrayItem() has returned, so give it time before clicking
   * again.  Otherwise, the app could react to an unneeded second click after a later test
   * has closed the window, and open a new one.
   */
  async function openMainWindow(isOpen: () => Promise<boolean>) {
    // The script fails if the menu doesn't open, so try again.
    await expect(async() => {
      if (!await isOpen()) {
        await clickTrayItem(electronApp, 'Open main window');
      }
      await expect.poll(isOpen, { timeout: 15_000 }).toBe(true);
    }).toPass({ timeout: 120_000 });
  }

  test.beforeAll(async({ colorScheme }, testInfo) => {
    await resetData();
    if (process.platform === 'win32') {
      // WSL opens a welcome window when it starts a distro and the user has at most one,
      // unless this value is set.  The window can cover the tray icon.  Then the test's
      // clicks go to the window, and the tray menu doesn't open.
      await spawnFile('reg', ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss',
        '/v', 'OOBEComplete', '/t', 'REG_DWORD', '/d', '1', '/f'], { stdio: ['ignore', 'ignore', 'inherit'] });
    }

    const env = await startTrayHost();

    createDefaultSettings({
      application:     { startInBackground: true },
      containerEngine: { name: ContainerEngine.MOBY },
      kubernetes:      { enabled: false, version: '1.33.3' },
      diagnostics:     { connectivity: { interval: 1_000 } },
    });
    electronApp = await startRancherDesktop(testInfo, { mock: false, timeout: 120_000, env });
  });

  test.afterAll(async({ colorScheme }, testInfo) => {
    try {
      await teardown(electronApp, testInfo);
    } finally {
      stopTrayHost();
    }
  });

  // https://app.qase.io/case/RD-1
  // https://app.qase.io/case/RD-2
  // https://app.qase.io/case/RD-74
  // https://app.qase.io/case/RD-188
  test('the icon appears when the app starts in the background', async() => {
    await waitForItems(...actionItems);
    expect(await countWindows()).toBe(0);
  });

  // https://app.qase.io/case/RD-20
  // https://app.qase.io/case/RD-23
  test('the menu shows that Kubernetes is disabled', async() => {
    await waitForBackend('DISABLED');
    menuWithoutKubernetes = await waitForItems('Kubernetes is disabled', 'Open cluster dashboard', 'Container engine: dockerd (moby)');
    // The status item is always disabled, so this checks that the script can recognize
    // a disabled item.  If it couldn't, the next test would keep failing as expected
    // even after the bug is fixed.
    expect(menuWithoutKubernetes.get('Kubernetes is disabled')).toBe(false);
  });

  // Known bug: updateMenu() in pkg/rancher-desktop/main/tray.ts disables the item, but
  // then enables it again together with other items, because the backend isn't locked.
  // https://app.qase.io/case/RD-23
  test('the dashboard item is disabled while Kubernetes is disabled', () => {
    expect(menuWithoutKubernetes).toBeDefined();
    // Only the check below may fail.
    test.fail();
    expect(menuWithoutKubernetes.get('Open cluster dashboard')).toBe(false);
  });

  // https://app.qase.io/case/RD-47
  test('the menu shows whether the internet is reachable', async() => {
    async function setProxy(config: { mode?: 'system', proxyRules?: string }) {
      await electronApp.evaluate(async({ session }, config) => {
        await session.defaultSession.setProxy(config);
        await session.defaultSession.closeAllConnections();
      }, config);
    }

    await waitForItems('Network status: online');
    try {
      // This proxy doesn't exist, so the app's own connectivity check fails.
      await setProxy({ proxyRules: '127.0.0.1:1' });
      await waitForItems('Network status: offline');
    } finally {
      await setProxy({ mode: 'system' });
    }
    await waitForItems('Network status: online');
  });

  // https://app.qase.io/case/RD-20
  // https://app.qase.io/case/RD-24
  test('the menu shows that Kubernetes is running', async() => {
    // Change both settings at once, so that the backend restarts only once.
    await tool('rdctl', 'set', '--kubernetes.enabled=true', '--container-engine.name=containerd');
    await waitForBackend('STARTED');

    const menu = await waitForItems('Kubernetes is running', 'Container engine: containerd');

    expect(menu.get('Open cluster dashboard')).toBe(true);
  });

  // A real snapshot could finish before the test has read the menu, so the test creates
  // and deletes the lock file itself.  Then it sends the request that rdctl sends at the
  // end of a snapshot operation.  The request makes the app look for the lock file, and
  // it doesn't restart a backend that is already running.  During a snapshot operation,
  // a dialog blocks the main window.  That window isn't open yet, so the dialog doesn't
  // appear here.
  // https://app.qase.io/case/RD-173
  // https://app.qase.io/case/RD-174
  test('a snapshot operation disables the menu items except the one for the main window', async() => {
    const checkLock = () => tool('rdctl', 'api', '/v1/backend_state', '--method', 'PUT', '--body', '{"vmState":"STARTED"}');
    const waitForEnabledItems = (labels: string[]) =>
      waitForMenu(menu => expect(actionItems.filter(label => menu.get(label))).toEqual(labels));

    await waitForEnabledItems(actionItems);
    fs.writeFileSync(lockFile, JSON.stringify({ action: 'Creating snapshot "other"' }));
    await checkLock();
    await waitForEnabledItems(['Open main window']);

    fs.rmSync(lockFile);
    await checkLock();
    await waitForEnabledItems(actionItems);
    expect(await getBackendState()).toBe('STARTED');
  });

  // https://app.qase.io/case/RD-75
  test('the menu opens the main window', async() => {
    const [window] = await Promise.all([
      electronApp.waitForEvent('window', { timeout: 120_000 }),
      openMainWindow(async() => await countWindows() > 0),
    ]);

    await expect(new NavPage(window).preferencesButton).toBeVisible({ timeout: 60_000 });
    mainWindow = window;
  });

  // RD-71 starts the app a second time instead of using the menu.  Both bring back the
  // window with the same function.
  // https://app.qase.io/case/RD-71
  // https://app.qase.io/case/RD-75
  test('the menu restores the minimized main window', async() => {
    test.skip(process.platform === 'linux', 'Xvfb runs without a window manager, so windows cannot be minimized');

    const browserWindow = await electronApp.browserWindow(mainWindow);
    const isMinimized = () => browserWindow.evaluate((window: Electron.BrowserWindow) => window.isMinimized());

    await browserWindow.evaluate((window: Electron.BrowserWindow) => window.minimize());
    await expect.poll(isMinimized, { timeout: 30_000 }).toBe(true);
    await openMainWindow(async() => !await isMinimized());
    expect(await browserWindow.evaluate((window: Electron.BrowserWindow) => window.isVisible())).toBe(true);
    expect(await countWindows()).toBe(1);
  });

  // https://app.qase.io/case/RD-71
  // https://app.qase.io/case/RD-75
  test('the restored main window has the focus', async() => {
    test.skip(process.platform === 'linux', 'Xvfb runs without a window manager, so windows cannot be minimized');

    const browserWindow = await electronApp.browserWindow(mainWindow);

    await expect.poll(() => browserWindow.evaluate((window: Electron.BrowserWindow) => window.isFocused()), { timeout: 30_000 }).toBe(true);
  });

  // https://app.qase.io/case/RD-74
  // https://app.qase.io/case/RD-188
  test('hiding the icon does not stop the app', async() => {
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.close()));
    await expect.poll(countWindows, { timeout: 60_000 }).toBe(0);

    await tool('rdctl', 'set', '--application.hide-notification-icon=true');
    // On Windows, the script can miss an icon when the system is slow to list the
    // hidden icons.  So one empty menu doesn't prove that the icon is gone.
    await expect(async() => {
      for (let i = 0; i < 3; i++) {
        expect([...(await readTrayMenu(electronApp)).keys()]).toEqual([]);
      }
    }).toPass({ timeout: 120_000 });
    expect(await getBackendState()).toBe('STARTED');
    expect(await countWindows()).toBe(0);

    await tool('rdctl', 'set', '--application.hide-notification-icon=false');
    await waitForItems(...actionItems, 'Kubernetes is running');
  });
});
