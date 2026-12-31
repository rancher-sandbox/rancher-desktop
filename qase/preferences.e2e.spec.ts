import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect, test } from '@playwright/test';

import { checkbox, closeWindow, getSettings, isCI, openWindow, radio, resetData, selectRadio } from './utils';

import { NavPage } from '@/e2e/pages/nav-page';
import { PreferencesPage } from '@/e2e/pages/preferences';
import { createDefaultSettings, setUserProfile, startRancherDesktop, teardown, tool } from '@/e2e/utils/TestUtils';
import { CURRENT_SETTINGS_VERSION, defaultSettings, MountType, Settings, VMType } from '@pkg/config/settings';
import { START_LINE } from '@pkg/integrations/manageLinesInFile';
import { spawnFile } from '@pkg/utils/childProcess';
import paths from '@pkg/utils/paths';
import { RecursivePartial } from '@pkg/utils/typeUtils';

import type { ElectronApplication, Locator, Page, TestInfo } from '@playwright/test';

/**
 * Replaces the UI checks of the manual QASE cases RD-20, RD-23 to RD-26, RD-29,
 * RD-31, RD-32, RD-64 to RD-68, RD-71, RD-74, RD-75, RD-159 to RD-163, RD-187, and
 * RD-188.  The tests check that each control changes its setting.  The mock backend
 * ignores the settings, so tests in bats/tests check what they do to the VM.
 * kubernetes-version-and-image-pull.e2e.spec.ts checks how the Images page shows
 * allowed and refused pulls.
 */

const kubernetesVersion = '1.33.3';

let electronApp: ElectronApplication;
let page: Page;
let navPage: NavPage;

test.skip(!isCI, 'These tests delete all Rancher Desktop data and edit shell startup files, so they only run in CI.');

async function launch(testInfo: TestInfo, logVariant: string, env?: Record<string, string>) {
  await resetData();
  // The mock backend can't pick a default version from its empty list, and Apply
  // stays disabled while Kubernetes is enabled without a version.
  createDefaultSettings({ kubernetes: { version: kubernetesVersion } });
  electronApp = await startRancherDesktop(testInfo, { logVariant, env });
  page = await electronApp.firstWindow();
  navPage = new NavPage(page);
  await navPage.progressBecomesReady();
}

async function openPreferences(): Promise<PreferencesPage> {
  return new PreferencesPage(await openWindow(electronApp, 'preferences', navPage.preferencesButton));
}

async function closePreferences(preferences: PreferencesPage, buttonName: 'Apply' | 'Cancel') {
  await expect(preferences.page.getByRole('button', { name: buttonName, exact: true })).toBeEnabled();
  await closeWindow(preferences.page, buttonName);
}

async function applyAndExpect(preferences: PreferencesPage, expected: RecursivePartial<Settings>) {
  await closePreferences(preferences, 'Apply');
  expect(await getSettings()).toMatchObject(expected);
}

test.describe('Preferences', () => {
  test.beforeAll(({ colorScheme }, testInfo) => launch(testInfo, 'unlocked'));

  test.afterAll(({ colorScheme }, testInfo) => teardown(electronApp, testInfo));

  // https://app.qase.io/case/RD-20
  test('the radio buttons switch the container engine', async() => {
    for (const [before, after, label] of [['moby', 'containerd', 'containerd'], ['containerd', 'moby', 'dockerd (moby)']]) {
      expect((await getSettings()).containerEngine.name).toBe(before);

      const preferences = await openPreferences();
      const { containerEngine } = preferences;

      await containerEngine.nav.click();
      await containerEngine.tabGeneral.click();
      await selectRadio(radio(containerEngine.containerEngine, label));
      await closePreferences(preferences, 'Apply');
      expect((await getSettings()).containerEngine.name).toBe(after);
    }
  });

  // https://app.qase.io/case/RD-25
  // https://app.qase.io/case/RD-26
  test('the checkbox disables and enables Traefik', async() => {
    for (const enabled of [false, true]) {
      const preferences = await openPreferences();
      const traefik = checkbox(preferences.page, 'Enable Traefik');

      await preferences.kubernetes.nav.click();
      await expect(traefik).toBeChecked({ checked: !enabled });
      await traefik.click();
      await expect(traefik).toBeChecked({ checked: enabled });
      await applyAndExpect(preferences, { kubernetes: { enabled: true, options: { traefik: enabled } } });
    }
  });

  // https://app.qase.io/case/RD-23
  // https://app.qase.io/case/RD-24
  test('the checkbox disables and enables Kubernetes', async() => {
    await expect(navPage.dashboardButton).toBeVisible();
    for (const enabled of [false, true]) {
      const preferences = await openPreferences();
      const { kubernetes } = preferences;
      const kubernetesCheckbox = checkbox(preferences.page, 'Enable Kubernetes');

      await kubernetes.nav.click();
      await expect(kubernetesCheckbox).toBeChecked({ checked: !enabled });
      await kubernetesCheckbox.click();
      await expect(kubernetesCheckbox).toBeChecked({ checked: enabled });
      await expect(kubernetes.kubernetesPort.locator('input')).toBeEnabled({ enabled });
      await applyAndExpect(preferences, { kubernetes: { enabled } });
      await expect(navPage.dashboardButton).toBeVisible({ visible: enabled });
    }
  });

  // https://app.qase.io/case/RD-29
  test('the window shows settings changed by rdctl', async() => {
    await tool('rdctl', 'set', '--container-engine.name=containerd', '--kubernetes.enabled=false', '--kubernetes.port=6444');

    const preferences = await openPreferences();
    const { containerEngine, kubernetes } = preferences;

    await containerEngine.nav.click();
    await containerEngine.tabGeneral.click();
    await expect(radio(containerEngine.containerEngine, 'containerd')).toBeChecked();
    await kubernetes.nav.click();
    await expect(checkbox(preferences.page, 'Enable Kubernetes')).not.toBeChecked();
    await expect(kubernetes.kubernetesPort.locator('input')).toHaveValue('6444');
    await closePreferences(preferences, 'Cancel');
    await tool('rdctl', 'set', '--container-engine.name=moby', '--kubernetes.enabled=true', '--kubernetes.port=6443');
  });

  // https://app.qase.io/case/RD-31
  // https://app.qase.io/case/RD-32
  test('the radio buttons add and remove the PATH entry in .bashrc', async() => {
    test.skip(os.platform() === 'win32', 'Rancher Desktop does not manage the PATH in shell files on Windows');

    const readBashrc = () => {
      try {
        return fs.readFileSync(path.join(os.homedir(), '.bashrc'), 'utf-8');
      } catch (error: any) {
        // The app deletes the file if it only had lines from Rancher Desktop.
        if (error.code === 'ENOENT') {
          return '';
        }
        throw error;
      }
    };
    const selectStrategy = async(label: string) => {
      const preferences = await openPreferences();
      const { application } = preferences;

      await application.nav.click();
      await application.tabEnvironment.click();
      await selectRadio(radio(application.pathManagement, label));
      await closePreferences(preferences, 'Apply');
    };

    await selectStrategy('Automatic');
    await expect.poll(readBashrc).toContain(`${ START_LINE }\nexport PATH="${ paths.integration }:$PATH"`);
    await selectStrategy('Manual');
    await expect.poll(readBashrc).not.toContain(START_LINE);
  });

  // https://app.qase.io/case/RD-74
  // https://app.qase.io/case/RD-188
  test('the Behavior checkboxes change their settings', async() => {
    const labels = [
      'Automatically start at login',
      'Start in the background',
      'Quit when closing application window',
      'Hide Notification Icon',
    ];

    let previous = [false, false, false, false];

    // Each round has a value for each label.  Over the three rounds, every setting
    // is turned on, and no two settings have the same values.  So if two checkboxes
    // change each other's settings, one of the rounds fails.
    for (const values of [
      [true, false, true, true],
      [false, true, true, false],
      [false, false, false, true],
    ]) {
      const preferences = await openPreferences();
      const { application } = preferences;

      await application.nav.click();
      await application.tabBehavior.click();
      for (const [index, label] of labels.entries()) {
        await expect(checkbox(preferences.page, label)).toBeChecked({ checked: previous[index] });
        if (values[index] !== previous[index]) {
          await checkbox(preferences.page, label).click();
        }
        await expect(checkbox(preferences.page, label)).toBeChecked({ checked: values[index] });
      }

      const [autoStart, startInBackground, quitOnClose, hideNotificationIcon] = values;

      await applyAndExpect(preferences, {
        application: {
          autoStart, startInBackground, window: { quitOnClose }, hideNotificationIcon,
        },
      });
      previous = values;
    }
  });

  // https://app.qase.io/case/RD-159
  // https://app.qase.io/case/RD-160
  test('the mount type and the 9p options are saved', async() => {
    test.skip(os.platform() === 'win32', 'Windows does not support mount types');

    const isMac = os.platform() === 'darwin';
    let preferences = await openPreferences();
    let { virtualMachine } = preferences;

    await virtualMachine.nav.click();
    await virtualMachine.tabVolumes.click();
    // On macOS 14 and later the defaults are virtiofs and VZ.
    await expect(isMac ? virtualMachine.virtiofs : virtualMachine.reverseSshFs).toBeChecked();
    await expect(virtualMachine.cacheMode).toBeHidden();
    if (isMac) {
      await virtualMachine.tabEmulation.click();
      await expect(virtualMachine.vz).toBeChecked();
      // 9p works only with QEMU.
      await selectRadio(virtualMachine.qemu);
      await virtualMachine.tabVolumes.click();
      // QEMU doesn't work with virtiofs.  The window doesn't select another mount type, but
      // the user can't apply the changes before selecting one.
      await expect(virtualMachine.virtiofs).toBeChecked();
      await expect(preferences.page.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();
    }
    await selectRadio(virtualMachine.ninep);
    await expect(virtualMachine.cacheMode.locator('select')).toHaveValue('mmap');
    await expect(virtualMachine.msizeInKib.locator('input')).toHaveValue('128');
    await expect(virtualMachine.protocolVersion.locator('select')).toHaveValue('9p2000.L');
    await expect(virtualMachine.securityModel.locator('select')).toHaveValue('none');

    await virtualMachine.cacheMode.locator('select').selectOption('loose');
    await virtualMachine.msizeInKib.locator('input').fill('256');
    await virtualMachine.protocolVersion.locator('select').selectOption('9p2000.u');
    await virtualMachine.securityModel.locator('select').selectOption('mapped-xattr');
    await closePreferences(preferences, 'Apply');

    const settings = await getSettings();

    expect(settings.virtualMachine.type).toBe('qemu');
    expect(settings.virtualMachine.mount.type).toBe('9p');
    expect(settings.experimental.virtualMachine.mount['9p']).toEqual({
      cacheMode: 'loose', msizeInKib: 256, protocolVersion: '9p2000.u', securityModel: 'mapped-xattr',
    });

    preferences = await openPreferences();
    ({ virtualMachine } = preferences);
    await virtualMachine.nav.click();
    await virtualMachine.tabVolumes.click();
    await expect(virtualMachine.ninep).toBeChecked();
    await expect(virtualMachine.cacheMode.locator('select')).toHaveValue('loose');
    if (isMac) {
      await virtualMachine.tabEmulation.click();
      await expect(virtualMachine.qemu).toBeChecked();
    }
    await closePreferences(preferences, 'Cancel');
  });

  // https://app.qase.io/case/RD-161
  test('virtiofs shows a warning until VZ is selected', async() => {
    test.skip(os.platform() !== 'darwin', 'Only macOS has VZ');

    await tool('rdctl', 'set', '--virtual-machine.type=qemu', '--virtual-machine.mount.type=reverse-sshfs');

    const preferences = await openPreferences();
    const { virtualMachine } = preferences;
    const warning = virtualMachine.mountType.getByText('The option requires');

    await virtualMachine.nav.click();
    await virtualMachine.tabVolumes.click();
    await expect(virtualMachine.reverseSshFs).toBeChecked();
    await expect(warning).toBeHidden();
    await selectRadio(virtualMachine.virtiofs);
    await expect(warning).toBeVisible();
    await expect(virtualMachine.mountType.getByRole('link', { name: 'vz', exact: true })).toBeVisible();

    await virtualMachine.tabEmulation.click();
    await selectRadio(virtualMachine.vz);
    await virtualMachine.tabVolumes.click();
    await expect(virtualMachine.virtiofs).toBeChecked();
    await expect(warning).toBeHidden();
    await applyAndExpect(preferences, { virtualMachine: { type: VMType.VZ, mount: { type: MountType.VIRTIOFS } } });
  });

  // https://app.qase.io/case/RD-163
  test('the WSL proxy fields can be edited and saved once the proxy is enabled', async() => {
    test.skip(os.platform() !== 'win32', 'Only Windows has the WSL proxy');

    const preferences = await openPreferences();
    const { page: window, wsl } = preferences;
    const enabledCheckbox = checkbox(window, 'Enable the proxy used by rancher-desktop');
    const addButton = window.getByTestId('button-add');
    const fields = [
      ['Address', 'http://proxy.example.com'],
      ['Port', '8080'],
      ['Username', 'proxy-user'],
      ['Password', 'proxy-password'],
    ].map(([placeholder, value]) => ({ input: window.getByPlaceholder(placeholder, { exact: true }), value }));

    await wsl.nav.click();
    await wsl.tabProxy.click();
    await expect(enabledCheckbox).not.toBeChecked();
    for (const { input } of fields) {
      await expect(input).toBeDisabled();
    }
    await expect(addButton).toHaveCount(0);

    await enabledCheckbox.click();
    await expect(enabledCheckbox).toBeChecked();
    for (const { input, value } of fields) {
      await input.fill(value);
    }
    await addButton.click();
    await window.getByTestId('item-create').fill('example.com');
    await window.getByTestId('item-create').press('Enter');
    await expect(window.getByTestId('div-item-example.com')).toBeVisible();
    await applyAndExpect(preferences, {
      experimental: {
        virtualMachine: {
          proxy: {
            enabled:  true,
            address:  'http://proxy.example.com',
            port:     8080,
            username: 'proxy-user',
            password: 'proxy-password',
            noproxy:  [...defaultSettings.experimental.virtualMachine.proxy.noproxy, 'example.com'],
          },
        },
      },
    });
  });

  test.describe.serial('Allowed Images', () => {
    let preferences: PreferencesPage;

    const enabledCheckbox = () => preferences.containerEngine.allowedImagesCheckbox.locator('[role="checkbox"]');
    const patternRow = (pattern: string) => preferences.page.getByTestId(`div-item-${ pattern }`);
    const addButton = () => preferences.page.getByTestId('button-add');
    const newPattern = () => preferences.page.getByTestId('item-create');
    const applyButton = () => preferences.page.getByRole('button', { name: 'Apply', exact: true });
    const duplicateError = () => preferences.page.getByText('This item is a duplicate.');

    async function openTab() {
      preferences = await openPreferences();
      await preferences.containerEngine.nav.click();
      await preferences.containerEngine.tabAllowedImages.click();
    }

    async function addPattern(pattern: string) {
      await newPattern().fill(pattern);
      await newPattern().press('Enter');
      await expect(patternRow(pattern)).toBeVisible();
    }

    async function applyAndExpectPatterns(enabled: boolean, patterns: string[]) {
      await closePreferences(preferences, 'Apply');
      expect((await getSettings()).containerEngine.allowedImages).toEqual({ enabled, patterns });
    }

    // https://app.qase.io/case/RD-64
    // https://app.qase.io/case/RD-65
    // https://app.qase.io/case/RD-67
    test('patterns can be added once the list is enabled', async() => {
      await openTab();
      await expect(enabledCheckbox()).not.toBeChecked();
      await expect(addButton()).toHaveCount(0);
      await enabledCheckbox().click();
      await expect(enabledCheckbox()).toBeChecked();
      await addButton().click();
      await addPattern('busybox');
      // A double click on the empty part of the list also adds a pattern.
      await preferences.page.getByTestId('div-string-list-box').dblclick();
      await addPattern('rancher/[^/]+');
      await applyAndExpectPatterns(true, ['busybox', 'rancher/[^/]+']);
    });

    // https://app.qase.io/case/RD-67
    test('duplicate patterns are rejected', async() => {
      await openTab();
      await addButton().click();
      for (const duplicate of ['busybox', 'BusyBox']) {
        await newPattern().fill('');
        await expect(duplicateError()).toBeHidden();
        await newPattern().fill(duplicate);
        await newPattern().press('Enter');
        await expect(duplicateError()).toBeVisible();
        await expect(applyButton()).toBeDisabled();
      }
      await newPattern().fill('busybox');
      await expect(duplicateError()).toBeVisible();
    });

    // https://app.qase.io/case/RD-67
    // Known bug: every change of the text enables Apply.  The tab disables it only
    // when the error appears, not when one duplicate replaces another.
    test.fail('Apply stays disabled when one duplicate replaces another', async() => {
      await expect(applyButton()).toBeDisabled();
    });

    // https://app.qase.io/case/RD-67
    test('a new pattern can replace the duplicate', async() => {
      await addPattern('nginx');
      await expect(duplicateError()).toBeHidden();
      await applyAndExpectPatterns(true, ['busybox', 'rancher/[^/]+', 'nginx']);
    });

    // https://app.qase.io/case/RD-67
    test('patterns can be edited and deleted', async() => {
      await openTab();
      await patternRow('busybox').dblclick();
      await preferences.page.getByTestId('item-edit-busybox').fill('NGINX');
      await preferences.page.getByTestId('item-edit-busybox').press('Enter');
      await expect(duplicateError()).toBeVisible();
      await expect(applyButton()).toBeDisabled();
      await preferences.page.getByTestId('item-edit-busybox').fill('alpine');
      await preferences.page.getByTestId('item-edit-busybox').press('Enter');
      await expect(patternRow('alpine')).toBeVisible();
      await patternRow('nginx').click();
      await preferences.page.getByTestId('button-remove').click();
      await expect(patternRow('nginx')).toHaveCount(0);
      await applyAndExpectPatterns(true, ['alpine', 'rancher/[^/]+']);
    });

    // https://app.qase.io/case/RD-66
    test('disabling the list keeps the patterns but makes them read-only', async() => {
      await openTab();
      await enabledCheckbox().click();
      await expect(enabledCheckbox()).not.toBeChecked();
      await expect(patternRow('alpine')).toContainClass('readonly');
      await expect(addButton()).toHaveCount(0);
      await applyAndExpectPatterns(false, ['alpine', 'rancher/[^/]+']);
    });
  });
});

test.describe('WSL integrations', () => {
  test.skip(os.platform() !== 'win32', 'Only Windows has WSL integrations');

  let workdir: string | undefined;

  test.beforeAll(async({ colorScheme }, testInfo) => {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-qase-'));

    const wslExe = path.join(workdir, 'wsl.exe');
    const wslData = path.join(workdir, 'config.json');

    await spawnFile('go', ['build', '-o', wslExe, '.'], {
      stdio: 'inherit',
      cwd:   path.join(import.meta.dirname, '../src/go/mock-wsl'),
      env:   { ...process.env, CGO_ENABLED: '1' },
    });
    // The mock fails for all other commands, so the app can't set up the distros.  But
    // the app only reports these errors, and doesn't change the settings.  For a stopped
    // distro, the window shows the value in the settings.
    fs.writeFileSync(wslData, JSON.stringify({
      commands: [
        {
          args:   ['--list', '--verbose'],
          mode:   'repeated',
          stdout: '  NAME   STATE    VERSION\n  alpha  Stopped  2\n  beta   Stopped  2\n',
        },
        { args: ['--list', '--running', '--quiet'], mode: 'repeated' },
      ],
    }));
    await launch(testInfo, 'wsl', { RD_TEST_WSL_EXE: wslExe, RD_MOCK_WSL_DATA: wslData });
  });

  test.afterAll(async({ colorScheme }, testInfo) => {
    try {
      await teardown(electronApp, testInfo);
    } finally {
      if (workdir) {
        fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });

  // https://app.qase.io/case/RD-187
  test('the checkboxes turn the integration with a distro on and off', async() => {
    async function openTab(alphaEnabled: boolean) {
      const preferences = await openPreferences();
      const alpha = checkbox(preferences.page, 'alpha');

      await preferences.wsl.nav.click();
      await preferences.wsl.tabIntegrations.click();
      await expect(alpha).toBeChecked({ checked: alphaEnabled });
      await expect(checkbox(preferences.page, 'beta')).not.toBeChecked();

      return { preferences, alpha };
    }

    for (const enabled of [true, false]) {
      const { preferences, alpha } = await openTab(!enabled);

      await alpha.click();
      await expect(alpha).toBeChecked({ checked: enabled });
      await closePreferences(preferences, 'Apply');
      // The app removes the entry of a distro when the user turns its integration off.
      expect((await getSettings()).WSL.integrations).toEqual(enabled ? { alpha: true } : {});
    }
    await closePreferences((await openTab(false)).preferences, 'Cancel');
  });
});

test.describe('Locked preferences', () => {
  test.beforeAll(async({ colorScheme }, testInfo) => {
    await setUserProfile(null, {
      version:         CURRENT_SETTINGS_VERSION,
      containerEngine: { name: 'containerd', allowedImages: { enabled: true, patterns: ['busybox'] } },
      kubernetes:      { version: kubernetesVersion, port: 6444 },
    });
    await launch(testInfo, 'locked');
  });

  test.afterAll(async({ colorScheme }, testInfo) => {
    try {
      await teardown(electronApp, testInfo);
    } finally {
      await setUserProfile(null, null);
    }
  });

  async function expectLocked() {
    const preferences = await openPreferences();
    const { containerEngine, kubernetes } = preferences;
    const { allowedImagesCheckbox } = containerEngine;

    await containerEngine.nav.click();
    await containerEngine.tabGeneral.click();
    await expect(containerEngine.containerEngine.locator('.icon-lock')).toBeVisible();
    await radio(containerEngine.containerEngine, 'dockerd (moby)').click();
    await expect(radio(containerEngine.containerEngine, 'containerd')).toBeChecked();

    await containerEngine.tabAllowedImages.click();
    await allowedImagesCheckbox.locator('[role="checkbox"]').click();
    await expect(allowedImagesCheckbox.locator('[role="checkbox"]')).toBeChecked();
    await expect(preferences.page.getByTestId('div-item-busybox')).toContainClass('readonly');
    await expect(preferences.page.getByTestId('button-add')).toHaveCount(0);
    await containerEngine.enabledLockedField.hover();
    await expect(preferences.page.getByText('This setting is locked by organization policy.')).toBeVisible();

    await kubernetes.nav.click();
    for (const [fieldset, control] of [[kubernetes.kubernetesVersion, 'select'], [kubernetes.kubernetesPort, 'input']] as const) {
      await expect(fieldset.locator('.icon-lock')).toBeVisible();
      await expect(fieldset.locator(control)).toBeDisabled();
    }
    await expect(kubernetes.kubernetesToggle.locator('.icon-lock')).toHaveCount(0);
    await closePreferences(preferences, 'Cancel');
  }

  // https://app.qase.io/case/RD-68
  // https://app.qase.io/case/RD-75
  // https://app.qase.io/case/RD-162
  test('locked settings have a lock icon and cannot be changed', expectLocked);

  // https://app.qase.io/case/RD-71
  // https://app.qase.io/case/RD-75
  test('settings stay locked after the main window was closed and reopened', async() => {
    // On Windows Playwright starts the app through a shell, so electronApp.process() is
    // the shell.
    const executable = await electronApp.evaluate(() => process.execPath);
    const mainScript = path.join(import.meta.dirname, '../dist/app/background.js');

    await page.close();

    // Playwright can't click "Open main window" in the tray menu.  Start the app
    // a second time instead.  The first instance then opens its main window with
    // the same function, and the second one exits with code 201.
    const [window] = await Promise.all([
      electronApp.waitForEvent('window'),
      expect(spawnFile(executable, ['--no-sandbox', mainScript], { stdio: 'ignore' })).rejects.toMatchObject({ code: 201 }),
    ]);

    page = window;
    navPage = new NavPage(page);
    await expectLocked();
  });
});
