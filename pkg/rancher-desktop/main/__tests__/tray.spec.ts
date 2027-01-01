/** @jest-environment node */

import { jest } from '@jest/globals';
import _ from 'lodash';

import { VMBackend } from '@pkg/backend/backend';
import { State } from '@pkg/backend/k8s';
import { defaultSettings } from '@pkg/config/settings';
import mainEvents from '@pkg/main/mainEvents';
import mockModules from '@pkg/utils/testUtils/mockModules';

/** The items of the tray icon's current menu. */
let menu: Electron.MenuItemConstructorOptions[];
const steve = { port: 0 };

mockModules({ '@pkg/utils/logging': undefined });
mockModules({
  '@pkg/backend/kubeconfig': { getKubeConfigPaths: () => Promise.resolve([]) },
  '@pkg/backend/steve':      { Steve: { getInstance: () => steve } },
  '@pkg/main/i18n':          { onLocaleChange: () => () => {}, t: (key: string) => key },
  '@pkg/main/ipcMain':       { getIpcMainProxy: () => ({ on() {}, removeListener() {} }) },
  '@pkg/main/networking':    { checkConnectivity: jest.fn() },
  '@pkg/window':             { openMain: jest.fn(), send: jest.fn() },
  '@pkg/window/dashboard':   { openDashboard: jest.fn() },
  '@pkg/window/preferences': { openPreferences: jest.fn() },
  electron:                  {
    Menu: { buildFromTemplate: (template: typeof menu) => template },
    Tray: class {
      destroy() {}
      isDestroyed() {
        return false;
      }

      setContextMenu(newMenu: typeof menu) {
        menu = newMenu;
      }

      setImage() {}
      setToolTip() {}
    },
  },
});

const { Tray } = await import('../tray');

describe('Tray', () => {
  const settings = _.cloneDeep(defaultSettings);
  const tray = Tray.getInstance(settings);

  afterAll(() => tray.hide());

  it.each([
    { state: State.STARTED, kubernetes: true, port: 1234, lock: '', enabled: true },
    { state: State.STARTED, kubernetes: true, port: 1234, lock: 'locked', enabled: false },
    { state: State.STARTED, kubernetes: true, port: 0, lock: '', enabled: false },
    { state: State.STARTED, kubernetes: false, port: 1234, lock: '', enabled: false },
    { state: State.DISABLED, kubernetes: false, port: 1234, lock: '', enabled: false },
    { state: State.STARTING, kubernetes: true, port: 1234, lock: '', enabled: false },
    { state: State.ERROR, kubernetes: true, port: 1234, lock: '', enabled: false },
  ])('sets the dashboard item to enabled=$enabled for state $state, Kubernetes enabled=$kubernetes, Steve port $port, lock "$lock"', ({ state, kubernetes, port, lock, enabled }) => {
    steve.port = port;
    settings.kubernetes.enabled = kubernetes;
    mainEvents.emit('settings-update', settings);
    mainEvents.emit('backend-locked-update', lock);
    mainEvents.emit('k8s-check-state', { state } as VMBackend);

    expect(menu.find(item => item.id === 'dashboard')?.enabled).toBe(enabled);
    expect(menu.find(item => item.id === 'preferences')?.enabled).toBe(!lock);
  });
});
